import type { ExternalWorkspaceAdmissionsStatus, ExternalWorkspaceBindingView, PendingExternalWorkspaceRequest } from "@simulatorlife/autodev-core";
import React from "react";

import { Button } from "../../components/forms/Button.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { pageRows, Pagination } from "../../components/navigation/Pagination.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, StatusBadge, type StatusBadgeStatus } from "../../components/status/StatusBadge.ts";
import { MUTED_BODY_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, DEFAULT_MCPS_LIST_OFFSETS, MCPS_LIST_PAGE_SIZE, mcpsListHref, type McpsListOffsets } from "../../lib/routes.ts";

/**
Operator controls for concurrent external (ChatGPT) workspace admission.

External conversations can discover tools and initiate pending requests, but
never gain workspace execution authority until an operator explicitly binds
the conversation digest and role to an authorized workspace directory.
*/
export interface ExternalWorkspaceAdmissionsPanelProperties {
    readonly admissions: ExternalWorkspaceAdmissionsStatus | null;
    readonly roles: readonly string[];
    readonly pageOffsets?: McpsListOffsets;
}

const ACTION = "/api/mcp-gateway/external-workspaces";
const FIELD_CLASS = "block w-full rounded border border-border p-2 font-mono text-sm";

function admissionsStatus(admissions: ExternalWorkspaceAdmissionsStatus | null): {
    readonly status: StatusBadgeStatus;
    readonly label: string;
} {
    if (admissions === null) return { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL };
    // A badge speaks the Console's word, so a count carries the state word the
    // panel is about rather than the gateway's adjective.
    if (admissions.bindings.length > 0) {
        return {
            status: "ready",
            label: `${String(admissions.bindings.length)} Active binding${admissions.bindings.length === 1 ? "" : "s"}`
        };
    }
    if (admissions.pending.length > 0) {
        return {
            status: "warning",
            label: `${String(admissions.pending.length)} Pending request${admissions.pending.length === 1 ? "" : "s"}`
        };
    }
    return { status: "ready", label: "No active bindings" };
}

function bindingCard(binding: ExternalWorkspaceBindingView, revision: string): React.ReactElement {
    const conversationValue = React.createElement("span", { className: "font-mono text-sm" }, binding.conversationKey);
    const workspaceValue = React.createElement("span", { className: "break-all font-mono text-sm" }, binding.workspace);
    return React.createElement(
        "div",
        {
            key: binding.bindingId,
            className: "flex flex-col gap-3 rounded border border-border p-3",
            "data-external-binding": `${binding.role}:${binding.conversationKey}`
        },
        React.createElement(
            DetailGrid,
            { columns: 3 },
            React.createElement(DetailValue, { label: "Conversation" }, conversationValue),
            React.createElement(
                DetailValue,
                { label: "Role" },
                React.createElement(EntityLink, { href: agentDetailHref(binding.role) }, binding.role)
            ),
            React.createElement(DetailValue, { label: "Admitted by" }, binding.admittedBy),
            React.createElement(DetailValue, { label: "Workspace", rowClassName: "sm:col-span-2" }, workspaceValue),
            React.createElement(DetailValue, { label: "Expires" }, binding.expiresAt)
        ),
        React.createElement(
            "form",
            {
                method: "POST",
                action: ACTION,
                className: "flex justify-end",
                // A form is a landmark, and a landmark a reader cannot name is
                // one they cannot jump to.
                "aria-label": `Revoke the admission of ${binding.conversationKey}`
            },
            React.createElement("input", {
                type: "hidden",
                name: "action",
                value: "revoke"
            }),
            React.createElement("input", {
                type: "hidden",
                name: "expectedRevision",
                value: revision
            }),
            React.createElement("input", {
                type: "hidden",
                name: "conversationKey",
                value: binding.conversationKey
            }),
            React.createElement("input", {
                type: "hidden",
                name: "role",
                value: binding.role
            }),
            React.createElement(Button, { type: "submit", variant: "destructive" }, "Revoke")
        )
    );
}

function hiddenField(name: string, value: string): React.ReactElement {
    return React.createElement("input", { type: "hidden", name, value });
}

function pendingApprovalForm(request: PendingExternalWorkspaceRequest, revision: string): React.ReactElement {
    const workspaceField = React.createElement("input", {
        name: "workspace",
        type: "text",
        required: true,
        placeholder: "Absolute path to workspace directory",
        className: FIELD_CLASS
    });
    const workspaceLabel = React.createElement(
        "label",
        { className: "flex flex-col gap-1 text-sm flex-1" },
        "Workspace directory (absolute path)",
        workspaceField
    );
    return React.createElement(
        "form",
        {
            method: "POST",
            action: ACTION,
            className: "flex flex-wrap items-end gap-3",
            // A form is a landmark, and a landmark a reader cannot name is one
            // they cannot jump to.
            "aria-label": `Authorize the workspace requested by ${request.conversationKey}`
        },
        hiddenField("action", "admit"),
        hiddenField("expectedRevision", revision),
        hiddenField("conversationKey", request.conversationKey),
        hiddenField("role", request.role),
        workspaceLabel,
        React.createElement(Button, { type: "submit", variant: "secondary" }, "Authorize workspace")
    );
}

function pendingCard(request: PendingExternalWorkspaceRequest, revision: string): React.ReactElement {
    const conversationValue = React.createElement("span", { className: "font-mono text-sm" }, request.conversationKey);
    return React.createElement(
        "div",
        {
            key: `${request.role}:${request.conversationKey}`,
            className: "flex flex-col gap-3 rounded border border-border p-3",
            "data-external-pending": `${request.role}:${request.conversationKey}`
        },
        React.createElement(
            DetailGrid,
            { columns: 3 },
            React.createElement(DetailValue, { label: "Pending conversation" }, conversationValue),
            React.createElement(
                DetailValue,
                { label: "Role" },
                React.createElement(EntityLink, { href: agentDetailHref(request.role) }, request.role)
            ),
            React.createElement(DetailValue, { label: "Last seen" }, request.lastSeenAt)
        ),
        pendingApprovalForm(request, revision)
    );
}

function admissionsBody(
    admissions: ExternalWorkspaceAdmissionsStatus,
    selectableRoles: readonly string[],
    pageOffsets: McpsListOffsets
): React.ReactElement {
    const bindingsPage = {
        offset: pageOffsets.bindingOffset,
        limit: MCPS_LIST_PAGE_SIZE,
        total: admissions.bindings.length
    };
    const visibleBindings = pageRows(admissions.bindings, bindingsPage);
    const bindingCards = visibleBindings.map((binding) => bindingCard(binding, admissions.revision));
    const activeBindings = React.createElement(
        "div",
        { className: "flex flex-col gap-2" },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Active conversation bindings"),
        admissions.bindings.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "No external conversations are currently bound to a workspace.")
            : React.createElement(
                  React.Fragment,
                  null,
                  React.createElement("div", { className: "flex flex-col gap-3" }, ...bindingCards),
                  React.createElement(Pagination, {
                      label: "Active conversation bindings",
                      ...bindingsPage,
                      hrefForOffset: (offset: number) => mcpsListHref(pageOffsets, "bindingOffset", offset)
                  })
              )
    );
    const pendingPage = {
        offset: pageOffsets.pendingOffset,
        limit: MCPS_LIST_PAGE_SIZE,
        total: admissions.pending.length
    };
    const visibleRequests = pageRows(admissions.pending, pendingPage);
    const pendingCards = visibleRequests.map((request) => pendingCard(request, admissions.revision));
    const pendingRequests =
        admissions.pending.length > 0
            ? React.createElement(
                  "div",
                  { className: "flex flex-col gap-2" },
                  React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Pending unbound conversations"),
                  React.createElement("div", { className: "flex flex-col gap-2" }, ...pendingCards),
                  React.createElement(Pagination, {
                      label: "Pending unbound conversations",
                      ...pendingPage,
                      hrefForOffset: (offset: number) => mcpsListHref(pageOffsets, "pendingOffset", offset)
                  })
              )
            : null;
    const conversationKeyInput = React.createElement("input", {
        name: "conversationKey",
        type: "text",
        required: true,
        pattern: "[0-9a-f]{24}",
        placeholder: "0123456789abcdef01234567",
        className: FIELD_CLASS
    });
    const roleOptions = selectableRoles.map((role) => React.createElement("option", { key: role, value: role }, role));
    const roleSelect = React.createElement(
        "select",
        {
            name: "role",
            className: FIELD_CLASS,
            defaultValue: selectableRoles[0]
        },
        ...roleOptions
    );
    const workspaceInput = React.createElement("input", {
        name: "workspace",
        type: "text",
        required: true,
        placeholder: "Absolute path to project directory",
        className: FIELD_CLASS
    });
    const rebindCheckbox = React.createElement("input", {
        name: "rebind",
        type: "checkbox",
        value: "1"
    });
    const admitForm = React.createElement(
        "form",
        {
            method: "POST",
            action: ACTION,
            className: "flex flex-col gap-3 rounded border border-border p-3",
            // A form is a landmark, and a landmark a reader cannot name is one
            // they cannot jump to.
            "aria-label": "Admit conversation to workspace"
        },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Admit conversation to workspace"),
        React.createElement("input", {
            type: "hidden",
            name: "action",
            value: "admit"
        }),
        React.createElement("input", {
            type: "hidden",
            name: "expectedRevision",
            value: admissions.revision
        }),
        React.createElement(
            "div",
            { className: "grid gap-3 sm:grid-cols-3" },
            React.createElement("label", { className: "flex flex-col gap-1 text-sm" }, "Conversation digest (24 hex chars)", conversationKeyInput),
            React.createElement("label", { className: "flex flex-col gap-1 text-sm" }, "Role", roleSelect),
            React.createElement("label", { className: "flex flex-col gap-1 text-sm" }, "Workspace directory (absolute path)", workspaceInput)
        ),
        React.createElement(
            "div",
            {
                className: "flex flex-wrap items-center justify-between gap-3"
            },
            React.createElement(
                "label",
                { className: "flex items-center gap-2 text-sm" },
                rebindCheckbox,
                "Rebind if already authorized (creates new scope; never moves tasks)"
            ),
            React.createElement(Button, { type: "submit", variant: "secondary" }, "Admit workspace")
        )
    );
    return React.createElement(React.Fragment, null, activeBindings, pendingRequests, admitForm);
}

export function ExternalWorkspaceAdmissionsPanel({
    admissions,
    roles,
    pageOffsets = DEFAULT_MCPS_LIST_OFFSETS
}: ExternalWorkspaceAdmissionsPanelProperties): React.JSX.Element {
    const verdict = admissionsStatus(admissions);
    const selectableRoles = roles.length > 0 ? roles : ["orchestrator"];
    const heading = React.createElement(
        "h2",
        {
            id: "external-workspace-admissions-heading",
            className: SECTION_HEADING_CLASS
        },
        "External Workspace Admissions"
    );
    const header = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-3" },
        heading,
        React.createElement(StatusBadge, verdict)
    );
    const description = React.createElement(
        "p",
        { className: MUTED_BODY_CLASS },
        "Unbound external conversations can discover tools but cannot execute workspace-dependent MCP calls until an operator authorizes a workspace directory here or via `autodev gateway external admit`. Rebinding mints a fresh scope and never moves existing tasks."
    );
    const body =
        admissions === null
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "External workspace admission state is unavailable.")
            : admissionsBody(admissions, selectableRoles, pageOffsets);
    return React.createElement(
        "section",
        {
            className: `${DETAIL_PANEL_CLASS} flex flex-col gap-4`,
            "aria-labelledby": "external-workspace-admissions-heading",
            "data-external-workspace-admissions-status": verdict.label
        },
        header,
        description,
        body
    );
}
