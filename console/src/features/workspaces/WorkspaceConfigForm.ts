"use client";

import { type ControlApiWorkspaceRecord, isGithubWorkspace, WORKSPACE_DELIVERIES, workspaceDelivery } from "@simulatorlife/autodev-core";
import React, { useRef } from "react";

import { AutoSubmitSelectField } from "../../components/forms/AutoSubmitSelectField.ts";
import { TextField } from "../../components/forms/TextField.ts";
import { StatusBadge } from "../../components/status/StatusBadge.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { workspaceConfigPath } from "../../lib/routes.ts";
import { FINISHED_WORK_LABEL, WORKSPACE_DELIVERY_LABELS, workspaceConfigDisabledReason, workspaceRoleScopeFields } from "./config.ts";
import { workspaceConfigBadgeLabel, workspaceConfigBadgeVariant } from "./workspace-health.ts";

/**
The form that edits one workspace's base branch, role scope and delivery.

It is one control in two places, the workspace's row on the list and the
workspace's own page, with the same fields, route, revision check and disabled
reason in both. Enablement has its own switch beside the workspace.

A write replaces the whole of the workspace's configuration, so the form
carries the complete desired value, the current enablement included, and a
change writes it rather than staging an edit to be saved somewhere else.
*/
export interface WorkspaceConfigFormProperties {
    readonly workspace: ControlApiWorkspaceRecord;
    /**
  The revision the edit is based on.
  
  The write is a compare-and-swap on it, so the form carries the revision
  the operator's edit was written against rather than the revision the
  catalog may have moved to while the page was open. It is null when the
  catalog could not be read, which is also when the control cannot be used.
  */
    readonly revision: string | null;
    /**
  The status of the canonical catalog this read came from.
  */
    readonly catalogStatus: "valid" | "invalid" | "unavailable";
    /**
  Where the write answers to.
  
  The control is on the list and on the workspace's own page, and the write
  has to answer to whichever of the two it was made from: a write that
  answered somewhere else would leave the operator looking at a page that
  says nothing about the configuration they just changed. It is a bounded
  Workspaces path rather than a destination the browser chooses.
  */
    readonly returnTo: string;
}

/**
The names the route reads the form's fields by.
*/
const BASE_BRANCH_FIELD = "baseBranch";
const ROLES_FIELD = "agentRoles";
const DELIVERY_FIELD = "delivery";

export function WorkspaceConfigForm({ workspace, revision, catalogStatus, returnTo }: WorkspaceConfigFormProperties): React.JSX.Element {
    const roleScope = workspaceRoleScopeFields(workspace.agentRoles);
    const formReference = useRef<HTMLFormElement | null>(null);
    // What the last submission carried. A text field that has not changed since
    // then has nothing to write, so leaving the control does not write it again.
    const submitted = useRef<Record<string, string>>({
        [BASE_BRANCH_FIELD]: workspace.baseBranch,
        [ROLES_FIELD]: roleScope.agentRoles
    });
    const disabledReason = workspaceConfigDisabledReason(revision, catalogStatus);
    const isDisabled = disabledReason !== null;
    // The field ids have to be unique per page: the list repeats this control on
    // every row, and two controls sharing an id leave every label ambiguous.
    const fieldPrefix = `workspace-${workspace.id.replaceAll(/[^A-Za-z0-9]+/gu, "-")}`;

    const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
        const data = new FormData(event.currentTarget);
        submitted.current = {
            [BASE_BRANCH_FIELD]: String(data.get(BASE_BRANCH_FIELD) ?? ""),
            [ROLES_FIELD]: String(data.get(ROLES_FIELD) ?? "")
        };
    };

    const handleBlur = (event: React.FocusEvent<HTMLFormElement>): void => {
        const target = event.target as unknown as HTMLInputElement | null;
        if (target === null || (target.name !== BASE_BRANCH_FIELD && target.name !== ROLES_FIELD)) {
            return;
        }
        const form = event.currentTarget;
        // A field that still has the focus inside the form is not finished with:
        // the next change writes the whole configuration anyway.
        const active = form.ownerDocument.activeElement;
        if (active !== null && form.contains(active)) return;
        if (target.value === submitted.current[target.name]) return;
        form.requestSubmit();
    };

    const handleKeyDown = (event: React.KeyboardEvent<HTMLFormElement>): void => {
        if (event.key !== "Enter") return;
        const target = event.target as HTMLElement | null;
        if (target === null) return;
        if (target.tagName !== "INPUT" && target.tagName !== "TEXTAREA") return;
        // A form with more than one field does not submit on Enter by itself, and
        // a committed text field that cannot be committed with the keyboard is not
        // reachable without a pointer.
        event.preventDefault();
        formReference.current?.requestSubmit();
    };

    const roleScopeCell = React.createElement(
        "div",
        {
            className: "flex min-w-0 flex-col items-stretch gap-2",
            "data-workspace-configuration-scope": workspace.id,
            // A scope that is not configured and a scope that names no role are
            // different facts: the first admits every role, the second admits
            // none. The control keeps them apart, and says which one it is.
            "data-role-scope": workspace.agentRoles === null ? "not-configured" : workspace.agentRoles.length === 0 ? "empty" : "configured"
        },
        React.createElement(AutoSubmitSelectField, {
            name: "agentRolesMode",
            id: `${fieldPrefix}-role-scope`,
            label: "Role scope",
            stacked: true,
            options: [
                { value: "unscoped", label: "Any role may work here" },
                { value: "scoped", label: "Only the roles listed below" }
            ],
            defaultValue: roleScope.agentRolesMode,
            disabled: isDisabled,
            ...(disabledReason !== null && { disabledReason }),
            dataAttributes: {
                "data-workspace-configuration-role-scope": workspace.id
            }
        }),
        // A scope that names a role AutoDev does not define is a configuration
        // fault, and it belongs beside the scope that carries it: listing the
        // roles anyway would show a scope that excludes every agent that could
        // work here and say nothing about why.
        workspace.configuration.status === "invalid-role-scope"
            ? React.createElement(StatusBadge, {
                  status: workspaceConfigBadgeVariant(workspace.configuration),
                  label: workspaceConfigBadgeLabel(workspace.configuration)
              })
            : null
    );

    return React.createElement(
        "form",
        {
            method: "POST",
            action: workspaceConfigPath(workspace.id),
            // The columns follow the form's own width, because a table cell is
            // narrow in a wide window.
            className: "grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-3",
            "aria-label": `Edit the configuration for ${workspace.id}`,
            "data-workspace-configuration": workspace.id,
            "data-submit-on-change": "true",
            ref: formReference,
            onSubmit: handleSubmit,
            onBlur: handleBlur,
            onKeyDown: handleKeyDown
        },
        React.createElement("input", {
            type: "hidden",
            name: "expectedRevision",
            value: revision ?? ""
        }),
        // Where the write answers to. The route validates it against the
        // Workspaces paths before it redirects, so a destination the browser chose
        // freely cannot become a redirect off this Console.
        React.createElement("input", {
            type: "hidden",
            name: "returnTo",
            value: returnTo
        }),
        React.createElement("input", { type: "hidden", name: "enabled", value: String(workspace.enabled) }),
        React.createElement(TextField, {
            name: BASE_BRANCH_FIELD,
            id: `${fieldPrefix}-base-branch`,
            label: "Base branch",
            defaultValue: workspace.baseBranch,
            disabled: isDisabled,
            dataAttributes: {
                "data-workspace-configuration-base-branch": workspace.id
            }
        }),
        roleScopeCell,
        React.createElement(TextField, {
            name: ROLES_FIELD,
            id: `${fieldPrefix}-roles`,
            label: "Roles (comma-separated)",
            defaultValue: roleScope.agentRoles,
            disabled: isDisabled,
            dataAttributes: { "data-workspace-configuration-roles": workspace.id }
        }),
        // Only a GitHub repository has pull requests to deliver through.
        isGithubWorkspace(workspace)
            ? React.createElement(AutoSubmitSelectField, {
                  name: DELIVERY_FIELD,
                  id: `${fieldPrefix}-delivery`,
                  label: FINISHED_WORK_LABEL,
                  stacked: true,
                  options: WORKSPACE_DELIVERIES.map((value) => ({ value, label: WORKSPACE_DELIVERY_LABELS[value] })),
                  defaultValue: workspaceDelivery(workspace),
                  disabled: isDisabled,
                  ...(disabledReason !== null && { disabledReason }),
                  dataAttributes: { "data-workspace-configuration-delivery": workspace.id }
              })
            : null,
        disabledReason === null
            ? null
            : React.createElement(
                  "p",
                  {
                      className: `${MUTED_META_CLASS} col-span-full`,
                      "data-workspace-configuration-disabled": "true"
                  },
                  disabledReason
              ),
        React.createElement(
            "p",
            { className: `${MUTED_META_CLASS} col-span-full` },
            "A workspace's role scope names the roles that may work here. Any role leaves the scope open, an empty role list admits no role at all, and every change saves the whole workspace configuration."
        )
    );
}
