/**
Goal-scoped MCP call totals from the gateway's attributed spans.
*/

import type { UsageGoalMcpCallEvidence } from "@simulatorlife/autodev-core";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { StatGrid } from "../../components/panels/DetailGrid.ts";
import { MUTED_BODY_CLASS } from "../../components/ui/text-classes.ts";

const COUNT_FORMATTER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export interface GoalMcpActivityPanelProperties {
    readonly evidence: UsageGoalMcpCallEvidence | null;
    readonly unavailableMessage?: string | null;
}

function displayCount(value: number, isPartial: boolean): string {
    const count = COUNT_FORMATTER.format(value);
    return isPartial ? `At least ${count}` : count;
}

export function GoalMcpActivityPanel({ evidence, unavailableMessage }: GoalMcpActivityPanelProperties): React.JSX.Element {
    const heading = React.createElement("h2", { className: SECTION_HEADING_CLASS, id: "goal-mcp-activity-heading" }, "Goal MCP calls");
    const observed = evidence?.status === "observed" ? evidence : null;
    const unavailable = observed
        ? null
        : React.createElement(
              "p",
              { className: CALLOUT_WARNING_CLASS, role: "status" },
              unavailableMessage ?? "Goal MCP call telemetry is unavailable."
          );
    const warning = observed?.partial
        ? React.createElement(
              "p",
              { className: CALLOUT_WARNING_CLASS, role: "status" },
              "The source returned partial aggregate evidence; the displayed counts are lower bounds."
          )
        : null;
    const classificationNote =
        observed && observed.unclassifiedCalls > 0
            ? React.createElement(
                  "p",
                  { className: MUTED_BODY_CLASS },
                  "Some retained goal spans predate diagnostic and operation classification; those calls remain unclassified."
              )
            : null;
    const summary = observed
        ? React.createElement(
              StatGrid,
              { columns: 5 },
              React.createElement(StatCard, {
                  title: "Total invocations",
                  value: displayCount(observed.calls, observed.partial),
                  subtitle: "Gateway-observed goal tool calls"
              }),
              React.createElement(StatCard, {
                  title: "Operations",
                  value: displayCount(observed.operationCalls, observed.partial),
                  subtitle: "Goal reads, mutations and continuation controls"
              }),
              React.createElement(StatCard, {
                  title: "Diagnostics",
                  value: displayCount(observed.diagnosticCalls, observed.partial),
                  subtitle: "Standalone goal status lookups"
              }),
              React.createElement(StatCard, {
                  title: "Unclassified",
                  value: displayCount(observed.unclassifiedCalls, observed.partial),
                  subtitle: "Goal calls without a classification tag"
              }),
              React.createElement(StatCard, {
                  title: "Errors",
                  value: displayCount(observed.errors, observed.partial),
                  subtitle: "Errored goal tool invocations"
              })
          )
        : null;
    const note = React.createElement(
        "p",
        { className: MUTED_BODY_CLASS },
        "These counts describe tool invocations. They do not establish that a goal transition committed or that a continuation reached ChatGPT."
    );
    return React.createElement(
        "section",
        {
            className: `${LIST_PANEL_CLASS} flex flex-col gap-4`,
            "aria-labelledby": "goal-mcp-activity-heading"
        },
        heading,
        unavailable,
        summary,
        warning,
        classificationNote,
        note
    );
}
