import type { ControlApiWorkspaceRecord } from "@simulatorlife/autodev-core";
import React from "react";

import { namedAfterVisible } from "../../components/ui/accessible-name.ts";
import { StatePillButton } from "../../components/ui/state-pill.ts";
import { workspaceConfigPath } from "../../lib/routes.ts";
import { workspaceConfigDisabledReason, workspaceRoleScopeFields } from "./config.ts";

export interface WorkspaceEnablementControlProperties {
    readonly workspace: ControlApiWorkspaceRecord;
    readonly revision: string | null;
    readonly catalogStatus: "valid" | "invalid" | "unavailable";
    readonly returnTo: string;
}

/**
The one enable/disable control for a workspace.

A write replaces the workspace's whole configuration, so the form carries the
base branch and role scope unchanged beside the opposite enablement, against
the revision the page was read at.
*/
export function WorkspaceEnablementControl({
    workspace,
    revision,
    catalogStatus,
    returnTo
}: WorkspaceEnablementControlProperties): React.JSX.Element {
    const disabledReason = workspaceConfigDisabledReason(revision, catalogStatus);
    const label = workspace.enabled ? "Enabled" : "Disabled";
    const action = workspace.enabled
        ? `Disable workspace ${workspace.id}, preserving its base branch and roles`
        : `Enable workspace ${workspace.id} with its base branch and roles`;
    const fields = {
        expectedRevision: revision ?? "",
        returnTo,
        enabled: String(!workspace.enabled),
        baseBranch: workspace.baseBranch,
        ...workspaceRoleScopeFields(workspace.agentRoles)
    };
    return React.createElement(
        "form",
        {
            role: "group",
            method: "POST",
            action: workspaceConfigPath(workspace.id),
            className: "inline-flex",
            "data-enablement-form": "workspace"
        },
        ...Object.entries(fields).map(([name, value]) => React.createElement("input", { key: name, type: "hidden", name, value })),
        React.createElement(StatePillButton, {
            state: workspace.enabled ? "on" : "off",
            label,
            accessibleName: namedAfterVisible(label, disabledReason ?? action),
            disabled: disabledReason !== null,
            kind: "workspace",
            target: workspace.id,
            status: workspace.enabled ? "enabled" : "disabled",
            unavailable: disabledReason !== null
        })
    );
}
