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
import { CHIP_TONE_CLASS } from "../../components/tables/Chips.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { MONO_ID_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref } from "../../lib/routes.ts";
import { RoleGrants, serverGrantSummary, skillGrantSummary, toolGrantSummary } from "./RoleGrants.ts";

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
    /**
    The grant search in the address, or an empty string.
    */
    readonly grantQuery?: string | undefined;
}

function accessLabel(readOnly: RoleCapabilityMatrix["readOnly"]): string {
    return readOnly ? "Read-only" : "Read / Write";
}

interface PolicyField {
    readonly key: keyof PermissionPolicy;
    readonly label: string;
    readonly text: (policy: PermissionPolicy) => string;
}

const POLICY_FIELDS: readonly PolicyField[] = [
    { key: "approvalPolicy", label: "Approval policy", text: (policy) => policy.approvalPolicy },
    { key: "approvalsReviewer", label: "Approvals reviewer", text: (policy) => policy.approvalsReviewer },
    { key: "webSearch", label: "Web search", text: (policy) => (policy.webSearch ? "Enabled" : "Disabled") }
];

/**
How the applied state reads.

The canonical source and the composed configuration are two facts. A policy
that was written and never composed is pending. A composed configuration nobody
could read is not observed, which says nothing about whether it matches.
*/
function appliedState(policy: PermissionPolicy | null, applied: PermissionPolicy | null): { readonly value: string; readonly detail: string | null } {
    if (policy === null || applied === null) return { value: NOT_OBSERVED_LABEL, detail: null };
    const differing = POLICY_FIELDS.filter(({ key }) => applied[key] !== policy[key]);
    return differing.length === 0
        ? { value: "Converged", detail: null }
        : { value: "Pending", detail: `Not applied yet: ${differing.map(({ label }) => label.toLowerCase()).join(", ")}` };
}

/**
One declared value, with the applied one beside it when the two differ.
*/
function policyValue(field: PolicyField, policy: PermissionPolicy | null, applied: PermissionPolicy | null): React.JSX.Element {
    const isDifferent = policy !== null && applied !== null && applied[field.key] !== policy[field.key];
    return React.createElement(
        DetailValue,
        { key: field.key, label: field.label },
        policy === null ? NOT_OBSERVED_LABEL : isDifferent ? React.createElement("span", null, field.text(policy)) : field.text(policy),
        isDifferent
            ? React.createElement(
                  "span",
                  { className: "mt-1 block text-xs text-warning", "data-policy-difference": field.key },
                  `Applied now: ${field.text(applied)}`
              )
            : null
    );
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
    executionContractObserved,
    grantQuery = ""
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
            id: "servers",
            header: "MCP Servers",
            cell: ({ row: { original: r } }) => serverGrantSummary(r),
            meta: { weight: 150 }
        },
        {
            id: "tools",
            header: "MCP Tools",
            cell: ({ row: { original: r } }) => toolGrantSummary(r),
            meta: { align: "prose", weight: 260 }
        },
        {
            id: "skills",
            header: "Skills",
            cell: ({ row: { original: r } }) => skillGrantSummary(r),
            meta: { weight: 120 }
        }
    ];

    const policyValues = React.createElement(DetailGrid, { columns: 3 }, ...POLICY_FIELDS.map((field) => policyValue(field, policy, applied)));
    const state = appliedState(policy, applied);
    const appliedStateCard = React.createElement(StatCard, {
        title: "Applied State",
        value: state.value,
        subtitle: state.detail ?? (applied === null ? `${appliedSource} was not read` : appliedSource)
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
        React.createElement(RoleGrants, { roleMatrices, executionContractObserved, query: grantQuery })
    );
}
