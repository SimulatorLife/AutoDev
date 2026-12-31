import type {
    AgentDefinition,
    ControlApiAgentDetailResponse,
    ControlApiProvidersResponse,
    ControlApiRuntimeResponse
} from "@simulatorlife/autodev-core";
import React from "react";

import { CodeBlock } from "../../components/code/CodeBlock.ts";
import { ENTITY_EYEBROW_CLASS, EntityTitle, SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { ControlFailureNotice, type ControlFailureNoticeProperties } from "../../components/status/ControlFailureNotice.ts";
import { ReconciliationPanel } from "../../components/status/ConvergenceBadge.ts";
import { NOT_OBSERVED_VALUE, StatusBadge, type StatusBadgeStatus } from "../../components/status/StatusBadge.ts";
import { Chip, chipList } from "../../components/tables/Chips.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, mcpDetailHref, skillDetailHref } from "../../lib/routes.ts";
import { LiveAgentCount } from "../runtime-live/LiveAgentCount.ts";
import { AgentEnablementControl } from "./AgentEnablementControl.ts";
import { AgentProviderSummary } from "./AgentProviderSummary.ts";
import { ConcurrencyLimitControl } from "./ConcurrencyLimitControl.ts";

export interface AgentDetailViewProperties {
    readonly agent: AgentDefinition;
    /**
  Desired-vs-actual state for this agent.
  
  The response guard makes this field a precondition of the page: without a
  well-formed reconciliation bundle the whole detail page fails closed rather
  than rendering half an agent. It was then dropped by the view mapper, so the
  page fetched it, validated it, and rendered none of it -- the only trace of
  a desired-vs-actual contract on the page was the agent's own `convergence`
  field, which is a different fact. `/prompts/[id]` renders the same panel
  from the same bundle; two detail pages for two mutable resources answered
  the same question differently.
  */
    readonly reconciliation: ControlApiAgentDetailResponse["reconciliation"];
    readonly providers?: ControlApiProvidersResponse | undefined;
    readonly runtime?: ControlApiRuntimeResponse | undefined;
    readonly controlFailed?: boolean | undefined;
    readonly controlRefusal?: ControlFailureNoticeProperties["refusal"];
}

export function AgentDetailView({
    agent,
    reconciliation,
    providers,
    runtime,
    controlFailed,
    controlRefusal
}: AgentDetailViewProperties): React.JSX.Element {
    const readiness = agent.status === "ready" || agent.status === "unavailable" ? agent.status : "not-observed";
    const validation = agent.valid === null ? "not-observed" : agent.valid ? "valid" : "invalid";

    const isOrchestrator = agent.kind === "orchestrator";
    const concurrency = runtime?.concurrency;

    const usageHref = `/usage?range=24H&agent=${encodeURIComponent(agent.role)}`;
    const usageLink = React.createElement(NavigationLink, { href: usageHref, className: ACTION_LINK_CLASS }, "View usage & changes");
    const identityHeader = React.createElement(
        "div",
        { className: "mb-5 flex flex-wrap items-start justify-between gap-4" },
        React.createElement(
            "div",
            // Shrinkable so the breadcrumb trail and the entity title below it
            // can ellipsize and wrap inside the panel instead of widening it.
            { className: "min-w-0 flex-1" },
            React.createElement(
                "p",
                {
                    className: ENTITY_EYEBROW_CLASS
                },
                "Agent role"
            ),
            React.createElement(EntityTitle, undefined, agent.role)
        ),
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-3" },
            usageLink,
            React.createElement(StatusBadge, {
                status: "configured",
                label: agent.configured ? "Configured" : "Not configured"
            })
        )
    );

    const configGrid = React.createElement(
        DetailGrid,
        { columns: 4, label: "Agent configuration" },
        React.createElement(DetailValue, { label: "Kind" }, agent.kind),
        React.createElement(DetailValue, { label: "Read-only" }, agent.readOnly ? "Yes" : "No"),
        React.createElement(DetailValue, { label: "Primary model" }, agent.primaryModel),
        React.createElement(DetailValue, { label: "Validation", valueClassName: null }, React.createElement(StatusBadge, { status: validation }))
    );

    const enablementControl = React.createElement(AgentEnablementControl, {
        role: agent.role,
        enablement: agent.enablement,
        convergence: agent.convergence,
        returnTo: agentDetailHref(agent.role)
    });

    const activeInstances = React.createElement(
        DetailValue,
        { label: "Active instances" },
        React.createElement(LiveAgentCount, {
            dimension: "byRole",
            countKey: agent.role,
            initialLiveAgents: runtime?.liveAgents
        })
    );

    const runtimeGrid = React.createElement(
        DetailGrid,
        { columns: 3 },
        React.createElement(StatusValue, {
            label: "Readiness",
            status: readiness
        }),
        React.createElement(StatusValue, {
            label: "Convergence",
            status: agent.convergence
        }),
        React.createElement(
            "div",
            {
                "data-live-agent-role": agent.role
            },
            activeInstances
        )
    );

    const assignedSkills = React.createElement(NameList, {
        heading: "Assigned skills",
        names: agent.tools.filter((tool) => tool.type === "skill").map((tool) => ({ name: tool.name, href: skillDetailHref(tool.name) })),
        note: "In each workspace, this role can also use the skills that repository keeps for itself."
    });

    const assignedMcpServers = React.createElement(NameList, {
        heading: "Assigned MCP servers",
        names: agent.tools
            .filter((tool) => tool.type === "mcp")
            .map((tool) => ({
                name: tool.server ?? tool.name,
                href: tool.server ? mcpDetailHref(tool.server) : undefined
            }))
    });

    const concurrencyLimitValue = React.createElement(
        DetailValue,
        {
            label: "Session concurrency limit",
            valueClassName: null
        },
        React.createElement(ConcurrencyLimitControl, {
            concurrency,
            // The address the operator is already on: the agent's own page,
            // which the page resolves by role.
            returnTo: agentDetailHref(agent.role)
        })
    );

    const concurrencyGrid = React.createElement(
        DetailGrid,
        { columns: 3 },
        React.createElement(DetailValue, { label: "Role execution kind" }, agent.kind),
        concurrencyLimitValue,
        React.createElement(
            DetailValue,
            { label: "Active subagent threads" },
            concurrency?.activeSubagentThreads === undefined ? NOT_OBSERVED_VALUE : String(concurrency.activeSubagentThreads)
        )
    );

    return React.createElement(
        PageBody,
        { feature: "agent-detail" },
        controlFailed ? React.createElement(ControlFailureNotice, { refusal: controlRefusal }) : null,
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS
            },
            identityHeader,
            configGrid
        ),
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "data-section": "agent-enablement"
            },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Enablement"),
            React.createElement(
                "p",
                { className: `mb-3 ${MUTED_META_CLASS}` },
                "Runtime owns whether this agent role is enabled. The refreshed value is authoritative after a change."
            ),
            enablementControl
        ),
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "aria-labelledby": "agent-runtime-heading"
            },
            React.createElement(
                "h3",
                {
                    id: "agent-runtime-heading",
                    className: SECTION_HEADING_CLASS
                },
                "Runtime observation"
            ),
            runtimeGrid
        ),
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "aria-label": "Reconciliation state",
                "data-section": "agent-reconciliation"
            },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Reconciliation"),
            React.createElement(ReconciliationPanel, {
                status: reconciliation.status,
                history: reconciliation.history
            })
        ),
        React.createElement(
            "section",
            {
                className: `grid grid-cols-1 gap-6 ${DETAIL_PANEL_CLASS} lg:grid-cols-2`
            },
            assignedSkills,
            assignedMcpServers
        ),
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "data-section": "agent-providers"
            },
            React.createElement(
                "h3",
                {
                    className: SECTION_HEADING_CLASS
                },
                "Eligible providers"
            ),
            React.createElement(
                "p",
                { className: `mb-3 ${MUTED_META_CLASS}` },
                isOrchestrator
                    ? "Orchestrator-role enablement. Provider controls and routing live in Providers."
                    : "Subagent-role enablement. Provider controls and routing live in Providers."
            ),
            React.createElement(AgentProviderSummary, { agent, providers })
        ),
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "data-section": "agent-concurrency"
            },
            React.createElement(
                "h3",
                {
                    className: SECTION_HEADING_CLASS
                },
                "Concurrency & Routing Limits"
            ),
            concurrencyGrid
        ),
        agent.systemPrompt === undefined
            ? React.createElement(
                  "section",
                  {
                      className: `${DETAIL_PANEL_CLASS} ${MUTED_TEXT_CLASS}`,
                      "data-prompt-state": "unavailable"
                  },
                  "Role prompt content is unavailable."
              )
            : React.createElement(
                  "section",
                  {
                      className: DETAIL_PANEL_CLASS,
                      "aria-labelledby": "agent-prompt-heading"
                  },
                  React.createElement(
                      "h3",
                      {
                          id: "agent-prompt-heading",
                          className: SECTION_HEADING_CLASS
                      },
                      "System prompt"
                  ),
                  React.createElement(CodeBlock, {
                      content: agent.systemPrompt,
                      ariaLabel: "Agent system prompt"
                  })
              )
    );
}

function NameList({
    heading,
    names,
    note
}: {
    readonly heading: string;
    readonly note?: string;
    readonly names: readonly { readonly name: string; readonly href?: string | undefined }[];
}): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "flex flex-col gap-3" },
        React.createElement(
            "h3",
            {
                className: SECTION_HEADING_CLASS
            },
            heading
        ),
        // The shared chip list rather than a second hand-typed one: this copy
        // carried its own geometry and, with it, no `max-w-full` and no
        // `truncate`, so a long skill or MCP identifier ran out of the panel
        // instead of ellipsing inside it. `className` restyles every chip while
        // keeping the shared chip presentation -- radius, padding, truncation.
        chipList({
            items: names,
            emptyLabel: "None configured",
            testId: "agent-names",
            renderItem: ({ name, href }) => React.createElement(Chip, { href, className: "font-mono" }, name)
        }),
        note ? React.createElement("p", { className: MUTED_META_CLASS }, note) : null
    );
}

function StatusValue({ label, status }: { readonly label: string; readonly status: StatusBadgeStatus }): React.JSX.Element {
    return React.createElement(DetailValue, { label, valueClassName: null }, React.createElement(StatusBadge, { status }));
}
