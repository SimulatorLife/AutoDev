import type { AgentDefinition, ControlApiProvidersResponse, ControlApiRuntimeResponse } from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { LiveCountRefresh } from "../../components/navigation/LiveCountRefresh.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailGrid, DetailValue, StatGrid } from "../../components/panels/DetailGrid.ts";
import { ControlFailureNotice, type ControlFailureNoticeProperties } from "../../components/status/ControlFailureNotice.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, StatusBadge } from "../../components/status/StatusBadge.ts";
import { Chip } from "../../components/tables/Chips.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { ENTITY_LINK_CLASS, MONO_VALUE_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { liveAgentCount } from "../live-agent-count.ts";
import { AgentEnablementControl } from "./AgentEnablementControl.ts";
import { AgentProviderSummary } from "./AgentProviderSummary.ts";
import { ConcurrencyLimitControl } from "./ConcurrencyLimitControl.ts";
import { AGENTS_PATH } from "./paths.ts";

export interface AgentsViewProperties {
    readonly agents: readonly AgentDefinition[];
    readonly providers?: ControlApiProvidersResponse | undefined;
    readonly runtime?: ControlApiRuntimeResponse | undefined;
    /**
  Whether the execution contract was read.
  
  The catalogue is the contract's roles, and the accessor that reads the
  contract falls back to an empty contract when the read fails: an empty
  contract and a contract nobody read look the same to a caller that only
  sees the roles. They are not the same claim -- the first says the contract
  declares no role, the second says nobody read it -- and the list says
  which one it is showing.
  */
    readonly executionContractObserved: boolean;
    readonly controlFailed?: boolean | undefined;
    readonly controlRefusal?: ControlFailureNoticeProperties["refusal"];
}

/**
An Agent's convergence is measured once an enablement change is applied and
observed. Before that the Runtime has nothing to reconcile.
*/
const NO_APPLIED_CHANGE_LABEL = "No applied change";

function agentConvergenceValue(agentCount: number, converged: number, reconciled: number): string | number {
    if (agentCount === 0) return NOT_OBSERVED_LABEL;
    return reconciled === agentCount ? converged : `${String(converged)} of ${String(reconciled)}`;
}

function agentConvergenceSubtitle(agentCount: number, reconciled: number): string {
    if (agentCount === 0) return "No reconciliation observation";
    if (reconciled === agentCount) return "Desired vs actual";
    return `${String(agentCount - reconciled)} with ${NO_APPLIED_CHANGE_LABEL.toLowerCase()}`;
}

export function AgentsView({
    agents,
    providers,
    runtime,
    executionContractObserved,
    controlFailed,
    controlRefusal
}: AgentsViewProperties): React.JSX.Element {
    const readinessObserved = agents.length > 0 && agents.every((agent) => agent.status === "ready" || agent.status === "unavailable");
    const readyAgents = agents.filter((agent) => agent.status === "ready").length;
    const convergedAgents = agents.filter((agent) => agent.convergence === "converged").length;
    const reconciledAgents = agents.filter((agent) => agent.convergence !== NOT_OBSERVED_STATUS).length;
    const convergenceValue = agentConvergenceValue(agents.length, convergedAgents, reconciledAgents);
    const convergenceSubtitle = agentConvergenceSubtitle(agents.length, reconciledAgents);

    const inFlightCount = runtime === undefined ? NOT_OBSERVED_LABEL : runtime.inFlightRequestCount;
    const emptyMessage = agentEmptyMessage(executionContractObserved);

    const columns: ColumnDef<DataTableFeatures, AgentDefinition>[] = [
        {
            id: "role",
            header: "Role / Agent",
            cell: ({ row: { original: agent } }) =>
                React.createElement(
                    "div",
                    {
                        className: "flex flex-col items-start gap-1"
                    },
                    React.createElement(
                        NavigationLink,
                        {
                            href: `/agents/${encodeURIComponent(agent.id)}`,
                            className: `block min-h-6 font-semibold text-fg ${ENTITY_LINK_CLASS}`,
                            "aria-label": `Open agent ${agent.role} (${agent.kind})`,
                            title: `${agent.role} (${agent.kind})`
                        },
                        React.createElement("span", null, agent.role),
                        React.createElement("span", { className: `ml-2 capitalize ${MUTED_META_CLASS}` }, `(${agent.kind})`)
                    ),
                    React.createElement(
                        "span",
                        {
                            className: `${MUTED_META_CLASS} tabular-nums`,
                            "data-live-agent-role": agent.role
                        },
                        `Active instances: ${liveAgentCount(runtime?.liveAgents, "byRole", agent.role)}`
                    ),
                    React.createElement(AgentEnablementControl, {
                        role: agent.role,
                        enablement: agent.enablement,
                        convergence: agent.convergence,
                        returnTo: AGENTS_PATH
                    })
                ),
            meta: {
                // The widest cell on the page: `orchestrator (orchestrator)` measures
                // 179px, which is 211 with the cell's own 32px of padding, and this is
                // the only column here that names a row rather than a property of one.
                //
                // Every weight on this table is sized to the larger of that content
                // budget and the column's own header, and the seven of them now add up
                // to 1076 -- the width the console actually gives this table at a 1440
                // viewport -- so the table fits its content column and every column is
                // visible without a sideways scroll.
                //
                // They used to add up to 1174 against that same 1076, which is what put
                // the MCPs column past the right edge of the content column: the budget
                // was 98px larger than the room it was declared against, so the table
                // scrolled sideways to a column nobody could see, and the width each
                // weight described was 9% wider than the column it was drawn in.
                //
                // The cell holds three things -- the role, the live count, and the
                // enablement control with its reason -- so it is a `tokens` column and
                // not a truncating one. `truncate` cannot ellipsize a cell whose content
                // is a column of blocks, so the row for an agent with no runtime
                // enablement projection was cut mid-sentence with nothing to say that
                // anything was cut.
                align: "tokens",
                weight: 215
            }
        },
        {
            id: "primaryModel",
            header: "Primary Model",
            cell: ({ row: { original: agent } }) =>
                React.createElement(
                    "span",
                    // The model id is the widest thing this column will ever hold, and a
                    // truncating cell is only titled when its content is a plain string
                    // -- a bare `<span>` recovers nothing on its own, so it titles
                    // itself the way `Chip` does.
                    { className: MONO_VALUE_CLASS, title: agent.primaryModel },
                    agent.primaryModel
                ),
            meta: {
                // `autodev/orchestrator` measures 145px, 177 with the cell own 32px of
                // padding. The model id titles itself, so narrowing it costs a truncation
                // the reader can recover rather than a status word with nothing behind it.
                //
                // 185 is the weight that holds those 177: at the table's new 1076px
                // budget the column is drawn 185px wide, and at the old 1174px budget the
                // same share came out at 170 and cut the model id's last glyph.
                weight: 185
            }
        },
        {
            id: "providers",
            header: "Providers",
            cell: ({ row: { original: agent } }) => React.createElement(AgentProviderSummary, { agent, providers }),
            meta: {
                align: "tokens",
                // The provider chips wrap -- that is the target state's rule for discrete
                // cell content -- and wrapping costs height, not legibility, so this is the
                // cheapest column on the page to narrow.
                //
                // 178 is all the slack the table's 1118px budget leaves this column.
                // It holds every provider chip but the longest, `antigravity-claude-gpt`
                // (178px, 210 with the cell's own 32px of inset), whose chip ellipsizes
                // its last glyphs and carries the full name on its title. Taking the
                // remaining 32px from Skills or MCPs would cut their common chips
                // (`playwright` needs all of MCPs' 122) on every row instead of one
                // provider's.
                weight: 178
            }
        },
        {
            id: "status",
            header: "Status",
            cell: ({ row: { original: agent } }) => React.createElement(StatusBadge, { status: agent.status }),
            meta: {
                // "Configured" measures 115px as a badge -- status dot, gap and padding --
                // against 52px of header text. Measuring only the badge label span reads
                // 83px here and calls the column fine while the badge is cut at its last
                // glyph on every row.
                //
                // 147 is the badge with the cell's own 32px of padding: the widest badge
                // this column holds.
                weight: 147
            }
        },
        {
            id: "convergence",
            header: "Convergence",
            // The Runtime reports an Agent's convergence only once an enablement
            // change has been applied and observed; until then there is nothing
            // to reconcile, which is what the badge says.
            cell: ({ row: { original: agent } }) =>
                React.createElement(StatusBadge, {
                    status: agent.convergence,
                    ...(agent.convergence === NOT_OBSERVED_STATUS && { label: NO_APPLIED_CHANGE_LABEL })
                }),
            meta: {
                // "Not observed" measures 128px as a badge, and its 101px header is the
                // longest on the page, so this column is bounded by its header at the floor
                // even though it reads less often than Status.
                //
                // 149 is that badge with the cell's own 32px of padding, with room
                // over the badge for a longer verdict.
                weight: 149
            }
        },
        {
            id: "skills",
            header: "Skills",
            cell: ({ row: { original: agent } }) => {
                const skills = agent.tools.filter((tool) => tool.type === "skill");
                if (skills.length === 0) {
                    return React.createElement("span", { className: MUTED_META_CLASS }, "None");
                }
                return React.createElement(
                    "ul",
                    {
                        className: "flex flex-wrap list-none items-center gap-1 p-0 m-0",
                        "data-agent-skills": agent.role
                    },
                    ...skills.map((skill) =>
                        React.createElement(
                            "li",
                            { key: skill.name, className: "flex min-w-0 items-center" },
                            React.createElement(
                                Chip,
                                {
                                    href: "/skills/" + encodeURIComponent(skill.name),
                                    // The name has to say which agent the chip belongs to: the
                                    // same skill is offered to many agents.
                                    label: `${skill.name} for the ${agent.id} role`,
                                    className: "font-mono"
                                },
                                skill.name
                            )
                        )
                    )
                );
            },
            meta: {
                align: "tokens",
                weight: 122
            }
        },
        {
            id: "mcps",
            header: "MCPs",
            cell: ({ row: { original: agent } }) => {
                const mcps = Array.from(new Set(agent.tools.filter((tool) => tool.type === "mcp").map((tool) => tool.server ?? tool.name)));
                if (mcps.length === 0) {
                    return React.createElement("span", { className: MUTED_META_CLASS }, "None");
                }
                return React.createElement(
                    "ul",
                    {
                        className: "flex flex-wrap list-none items-center gap-1 p-0 m-0",
                        "data-agent-mcps": agent.role
                    },
                    ...mcps.map((mcp) =>
                        React.createElement(
                            "li",
                            { key: mcp, className: "flex min-w-0 items-center" },
                            React.createElement(
                                Chip,
                                {
                                    href: "/mcps/" + encodeURIComponent(mcp),
                                    // The name has to say which agent the chip belongs to. The
                                    // same MCP server is served to many agents, so a links list
                                    // showed the same entry once per agent.
                                    label: `${mcp} for the ${agent.id} role`,
                                    className: "font-mono"
                                },
                                mcp
                            )
                        )
                    )
                );
            },
            meta: {
                align: "tokens",
                weight: 122
            }
        }
    ];

    return React.createElement(
        PageBody,
        { feature: "agents" },
        React.createElement(LiveCountRefresh),
        controlFailed ? React.createElement(ControlFailureNotice, { refusal: controlRefusal }) : null,
        React.createElement(
            StatGrid,
            { columns: 4 },
            React.createElement(StatCard, {
                title: "Ready Agents",
                value: readinessObserved ? readyAgents : NOT_OBSERVED_LABEL,
                subtitle: readinessObserved ? "Runtime health" : "No runtime health probe"
            }),
            React.createElement(StatCard, {
                title: "Converged Agents",
                value: convergenceValue,
                subtitle: convergenceSubtitle
            }),
            React.createElement(StatCard, {
                title: "In-Flight Requests",
                value: inFlightCount,
                subtitle: runtime === undefined ? NOT_OBSERVED_LABEL : "Active router turns"
            }),
            React.createElement(StatCard, {
                title: "Active Agent Instances",
                value: runtime?.liveAgents === undefined || runtime.liveAgents === null ? NOT_OBSERVED_LABEL : runtime.liveAgents.count,
                subtitle:
                    runtime?.liveAgents === undefined || runtime.liveAgents === null
                        ? "No live activity source"
                        : "Runtime live sessions and subagents"
            })
        ),
        React.createElement(
            "section",
            {
                "data-section": "configured-agents"
            },
            React.createElement(
                "h2",
                {
                    className: SECTION_HEADING_CLASS
                },
                "Configured Agents"
            ),
            React.createElement<DataTableProperties<AgentDefinition>>(DataTable, {
                data: agents,
                columns,
                keyExtractor: (agent: AgentDefinition) => agent.id,
                // The Control API answered, and it answered with no rows. That is an
                // observed empty catalog rather than an unreadable one -- a fetch that
                // fails renders the failure shell above instead of reaching here.
                // Unless the contract behind the catalogue was the read that failed,
                // in which case nobody read it and the list is not known to be empty.
                emptyMessage: emptyMessage
            })
        ),
        React.createElement(
            "section",
            {
                className: LIST_PANEL_CLASS,
                "data-section": "runtime-health"
            },
            React.createElement(
                "h2",
                {
                    className: SECTION_HEADING_CLASS
                },
                "Runtime Concurrency & Circuit Health"
            ),
            runtime === undefined
                ? React.createElement(
                      "p",
                      {
                          className: MUTED_META_CLASS,
                          "data-status": "not-observed"
                      },
                      NOT_OBSERVED_LABEL
                  )
                : runtimeHealthGrid(runtime)
        )
    );
}

/**
The observed runtime-health grid.

It lives in its own function so its rows are built at the top of their own
call chain instead of stacking on top of the section that hosts them.
*/
function runtimeHealthGrid(runtime: ControlApiRuntimeResponse): React.JSX.Element {
    return React.createElement(
        DetailGrid,
        { columns: 4 },
        React.createElement(
            DetailValue,
            {
                label: "Router Instance ID",
                // `break-all` would split the UUID mid-segment (`…0b1` / `3`).
                // A router instance id is a discrete identifier, so it wraps
                // between its own hyphen groups rather than inside one.
                valueClassName: "font-mono text-xs text-fg-secondary break-words"
            },
            runtime.routerInstanceId
        ),
        React.createElement(
            DetailValue,
            {
                label: "Lifecycle State",
                valueClassName: null
            },
            React.createElement(StatusBadge, {
                // Draining is a state in its own right, not a flavour of
                // "not ready", and it is already the badge's own word. Handing
                // the badge the raw `lifecycle.state` instead made this the one
                // row on the page that spelled the vocabulary differently from
                // every other badge on it.
                status: runtime.lifecycle.state === "draining" ? "pending" : "ready"
            })
        ),
        // Draining is an operational state of its own: the router stops
        // accepting new work while it finishes what is in flight, and
        // hiding that behind a plain "ready" would read as healthy.
        React.createElement(
            DetailValue,
            { label: "Draining", valueClassName: null },
            React.createElement(StatusBadge, {
                status: runtime.lifecycle.draining ? "pending" : "ready",
                label: runtime.lifecycle.draining ? "Draining" : "Not draining"
            })
        ),
        React.createElement(DetailValue, { label: "In-Flight Requests" }, String(runtime.inFlightRequestCount)),
        React.createElement(
            DetailValue,
            {
                label: "Session Concurrency Limit",
                rowClassName: "sm:col-span-2",
                valueClassName: null
            },
            React.createElement(ConcurrencyLimitControl, {
                concurrency: runtime.concurrency,
                returnTo: AGENTS_PATH
            })
        ),
        React.createElement(DetailValue, { label: "Active Subagent Threads" }, observed(runtime.concurrency.activeSubagentThreads)),
        React.createElement(DetailValue, { label: "Active Sessions" }, observed(runtime.concurrency.activeSessions)),
        React.createElement(DetailValue, { label: "Total Denials" }, observed(runtime.concurrency.denials)),
        React.createElement(
            DetailValue,
            {
                label: "Last Denial Reason",
                valueClassName: MONO_VALUE_CLASS,
                rowClassName: "sm:col-span-2"
            },
            runtime.concurrency.lastDenial === undefined || runtime.concurrency.lastDenial === null
                ? "None observed"
                : (runtime.concurrency.lastDenial.reason ?? NOT_OBSERVED_LABEL)
        )
    );
}

/**
Render one observed counter. An absent counter is not a zero: the Runtime
omits a field it has no evidence for, and printing `0` there would claim an
observed idle state that was never measured.
*/
function observed(value: number | undefined): string {
    return value === undefined ? NOT_OBSERVED_LABEL : String(value);
}

/**
What an empty agent list has to say.

The Control API answered, and it answered with no rows: an observed empty
catalogue, unless the read behind it was the one that failed. The catalogue
is the execution contract's roles, and the accessor that reads the contract
falls back to an empty contract when the read fails -- so "the contract
declares no role" and "nobody read the contract" are different claims, and
only one of them is an empty list.
*/
function agentEmptyMessage(isExecutionContractObserved: boolean): string {
    return isExecutionContractObserved ? "No agents are configured." : "The execution contract was not read, so the agent catalogue is not known.";
}
