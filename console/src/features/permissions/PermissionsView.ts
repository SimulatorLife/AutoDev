import type { PermissionPolicy, RoleCapabilityMatrix } from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { SourceView } from "../../components/code/SourceView.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { DetailGrid, DetailValue, StatGrid } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { Tag } from "../../components/status/Tag.ts";
import { Chip, CHIP_TONE_CLASS, chipList } from "../../components/tables/Chips.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { MONO_ID_CLASS, MONO_META_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, mcpDetailHref, mcpToolPath, skillDetailHref } from "../../lib/routes.ts";

export interface PermissionsViewProperties {
    /**
  The policy the canonical source states.
  
  Null when the source could not be read. Do not invent defaults.
  */
    readonly policy: PermissionPolicy | null;
    /**
  Whether the canonical source could be read, and whether it parsed.
  */
    readonly policyStatus: "valid" | "invalid" | "unavailable";
    /**
  Why the policy could not be read; null when it could.
  */
    readonly policyReason: string | null;
    /**
  The observed revision of the canonical source.
  */
    readonly revision: string | null;
    /**
  The canonical source's exact text, or null when it was not read.
  
  It is the source the policy above was parsed from, so the two views of the
  declaration are one read rather than two that can straddle a change.
  */
    readonly sourceText: string | null;
    /**
  The policy the Runtime applied, read from the composed configuration.
  */
    readonly applied: PermissionPolicy | null;
    /**
  Where the applied policy was read from.
  */
    readonly appliedSource: string;
    readonly roleMatrices: readonly RoleCapabilityMatrix[];
    /**
  Whether the execution contract was read.
  
  The role matrices are the contract's roles, and an unread contract falls
  back to an empty one. The page says which of the two it is showing: an
  empty matrix set is a different claim from a contract nobody read.
  */
    readonly executionContractObserved: boolean;
}

function accessLabel(readOnly: RoleCapabilityMatrix["readOnly"]): string {
    return readOnly ? "Read-only" : "Read / Write";
}

/**
How the applied state reads.

The canonical source and the composed configuration are two facts, and the
page says which of them it is showing. A policy that was written and never
composed is pending: the operator's change is recorded and the product is
not running it yet.
*/
function appliedStateLabel(policy: PermissionPolicy | null, applied: PermissionPolicy | null): string {
    if (policy === null) return NOT_OBSERVED_LABEL;
    if (applied === null) return "Pending";
    const isSame =
        applied.approvalPolicy === policy.approvalPolicy &&
        applied.approvalsReviewer === policy.approvalsReviewer &&
        applied.webSearch === policy.webSearch;
    return isSame ? "Converged" : "Pending";
}

export function PermissionsView({
    policy,
    policyStatus,
    policyReason,
    revision,
    sourceText,
    applied,
    appliedSource,
    roleMatrices,
    executionContractObserved
}: PermissionsViewProperties): React.JSX.Element {
    const columns: ColumnDef<DataTableFeatures, RoleCapabilityMatrix>[] = [
        {
            id: "role",
            header: "Agent Role",
            cell: ({ row: { original: r } }) => React.createElement(EntityLink, { href: agentDetailHref(r.role), className: MONO_ID_CLASS }, r.role),
            meta: {
                weight: 176
            }
        },
        {
            id: "readOnly",
            header: "Access",
            cell: ({ row: { original: r } }) =>
                React.createElement(Tag, {
                    className: CHIP_TONE_CLASS,
                    dataAttributes: {
                        "data-permission-access": r.readOnly ? "read-only" : "read-write"
                    },
                    children: accessLabel(r.readOnly)
                }),
            meta: {
                weight: 160
            }
        },
        {
            id: "mcps",
            header: "Allowed MCP Servers",
            cell: ({ row: { original: r } }) =>
                chipList({
                    items: r.allowedMcpServers,
                    // The chip keeps its shape and becomes the link: a name that
                    // opens the server's page is still a chip, and the chip's own
                    // tone is the resting colour.
                    renderItem: (server) => React.createElement(Chip, { href: mcpDetailHref(server), label: `Open MCP server ${server}` }, server),
                    emptyLabel: "No MCP servers",
                    testId: "role-mcps",
                    className: "font-mono"
                }),
            meta: {
                align: "tokens"
            }
        },
        {
            id: "skills",
            header: "Allowed Skills",
            cell: ({ row: { original: r } }) =>
                chipList({
                    items: r.allowedSkills,
                    renderItem: (skill) => React.createElement(Chip, { href: skillDetailHref(skill), label: `Open skill ${skill}` }, skill),
                    emptyLabel: "No skills",
                    testId: "role-skills"
                }),
            meta: {
                align: "tokens"
            }
        }
    ];

    const policyValues = React.createElement(
        DetailGrid,
        { columns: 3 },
        React.createElement(DetailValue, { label: "Approval policy" }, policy?.approvalPolicy ?? NOT_OBSERVED_LABEL),
        React.createElement(DetailValue, { label: "Approvals reviewer" }, policy?.approvalsReviewer ?? NOT_OBSERVED_LABEL),
        React.createElement(DetailValue, { label: "Web search" }, policy === null ? NOT_OBSERVED_LABEL : policy.webSearch ? "Enabled" : "Disabled")
    );
    const appliedStateCard = React.createElement(StatCard, {
        title: "Applied State",
        value: appliedStateLabel(policy, applied),
        subtitle: applied === null ? NOT_OBSERVED_LABEL : appliedSource
    });
    const canonicalSourceCard = React.createElement(StatCard, {
        title: "Canonical Source",
        value: policyStatus === "valid" ? "Readable" : NOT_OBSERVED_LABEL,
        subtitle: revision === null ? NOT_OBSERVED_LABEL : `revision ${revision.slice(0, 12)}`
    });

    return React.createElement(
        PageBody,
        { feature: "permissions" },
        React.createElement(
            "section",
            {
                className: "flex flex-col gap-3",
                "aria-labelledby": "permission-policy-heading"
            },
            React.createElement(
                "h2",
                {
                    id: "permission-policy-heading",
                    className: SECTION_HEADING_CLASS
                },
                "Permission Policy"
            ),
            policyReason === null
                ? null
                : React.createElement(
                      "p",
                      {
                          className: MUTED_TEXT_CLASS,
                          "data-permission-policy-unavailable": policyStatus
                      },
                      policyReason
                  ),
            // One selector over one declaration: the rendered side is the policy the
            // source states, and the JSONC side is that source with its comments.
            React.createElement(SourceView, {
                source: sourceText,
                format: "JSONC",
                rendered: policyValues,
                copyLabel: "permission source"
            }),
            React.createElement(StatGrid, { columns: 2 }, appliedStateCard, canonicalSourceCard)
        ),
        React.createElement(
            "div",
            null,
            React.createElement(
                "h2",
                {
                    className: SECTION_HEADING_CLASS
                },
                "Effective Role Capability Matrix"
            ),
            React.createElement<DataTableProperties<RoleCapabilityMatrix>>(DataTable, {
                data: roleMatrices,
                columns,
                keyExtractor: (r: RoleCapabilityMatrix) => r.role,
                // Observed and genuinely empty: the policy's own read fails closed, so
                // reaching here with a readable policy means the contract declared no
                // role. A contract nobody read is a different claim, and the page says
                // which of the two it is showing.
                emptyMessage: executionContractObserved
                    ? "No role capability matrices were observed."
                    : "The execution contract was not read, so no role capability matrix is known.",
                // The heading above already names the matrix; the region says so too,
                // because the matrix is the one table on this page whose cells hold
                // nothing focusable, and a named, focusable region is the only way a
                // keyboard operator reaches its right-hand columns.
                label: "Effective role capability matrix"
            })
        ),
        // Below the matrix rather than as a fifth column: a role's tool grants run
        // to a dozen names per server, and the Console measures every table header
        // against a browser-measured minimum that cannot be produced here. The
        // question this section answers -- may this role call *this* tool -- needs
        // the vertical room anyway.
        React.createElement(RoleToolExposure, {
            roleMatrices,
            executionContractObserved
        })
    );
}

/**
Which tools each role may call on each server it can reach.

The matrix above names the servers; this names the tools inside them.
Omitting the second half did not read as "not reported" -- it read as
unrestricted, because a role listed against `lsp` looked like a role that may
call all of it.

A role with no grants gets an explicit line rather than a missing entry,
because "reaches no MCP tools" and "its grants were not reported" must not
look alike.
*/
function RoleToolExposure({
    roleMatrices,
    executionContractObserved
}: {
    readonly roleMatrices: readonly RoleCapabilityMatrix[];
    readonly executionContractObserved: boolean;
}): React.JSX.Element {
    const granted = roleMatrices.filter((role) => Object.keys(role.allowedMcpTools).length > 0);
    return React.createElement(
        "section",
        {
            className: "flex flex-col gap-3",
            "data-testid": "role-tool-exposure"
        },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Role Tool Exposure"),
        granted.length === 0
            ? React.createElement(
                  "p",
                  { className: MUTED_TEXT_CLASS },
                  // The grants are the execution contract's, and a contract nobody read
                  // grants nothing to everybody. "No role has a grant" and "the grants
                  // were not read" are different claims.
                  executionContractObserved
                      ? "No role has an MCP tool grant recorded in the execution contract."
                      : "The execution contract was not read, so no MCP tool grants are known."
              )
            : React.createElement(
                  "ul",
                  { className: "flex flex-col gap-3" },
                  granted.map((role) =>
                      React.createElement(
                          "li",
                          {
                              key: role.role,
                              className: "flex flex-col gap-2",
                              "data-tool-role": role.role
                          },
                          React.createElement(EntityLink, { href: agentDetailHref(role.role), className: MONO_ID_CLASS }, role.role),
                          React.createElement(
                              "div",
                              { className: "flex flex-col gap-1.5" },
                              Object.entries(role.allowedMcpTools).map(([server, names]) =>
                                  React.createElement(
                                      "div",
                                      {
                                          key: server,
                                          className: "flex flex-wrap items-baseline gap-x-3 gap-y-1",
                                          "data-tool-server": server
                                      },
                                      React.createElement(EntityLink, { href: mcpDetailHref(server), className: MONO_META_CLASS }, server),
                                      chipList({
                                          items: names,
                                          // `*` is the contract's way of saying "every tool on
                                          // this server". It names no tool, so there is no
                                          // page to open and it stays text.
                                          renderItem: (tool) =>
                                              React.createElement(
                                                  Chip,
                                                  { href: tool === "*" ? undefined : mcpToolPath(server, tool), label: `Open tool ${tool}` },
                                                  tool
                                              ),
                                          // Empty is a real grant state: the contract named this
                                          // server for the role with no tools on it.
                                          emptyLabel: "No tools on this server",
                                          testId: "role-mcp-tools",
                                          className: "font-mono"
                                      })
                                  )
                              )
                          )
                      )
                  )
              )
    );
}
