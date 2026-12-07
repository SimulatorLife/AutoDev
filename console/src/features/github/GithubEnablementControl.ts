import type {
    ControlApiGithubManagedJob,
    ControlApiGithubWriteCapability,
    GithubWorkflowDefinition,
    GithubWorkflowMutableState
} from "@simulatorlife/autodev-core";
import React from "react";

import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, StatusBadge } from "../../components/status/StatusBadge.ts";
import { namedAfterVisible } from "../../components/ui/accessible-name.ts";
import { STATE_PILL_BUTTON_CLASS, STATE_PILL_TONE_CLASS } from "../../components/ui/state-pill.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

const MUTABLE_WORKFLOW_STATES = new Set(["active", "disabled_manually", "disabled_inactivity"]);

function isMutableState(state: GithubWorkflowDefinition["actionsState"]): state is GithubWorkflowMutableState {
    return state !== undefined && MUTABLE_WORKFLOW_STATES.has(state);
}

function workflowStatePresentation(state: GithubWorkflowDefinition["actionsState"]): {
    readonly pillState: "on" | "off" | "unknown";
    readonly badgeStatus: "active" | "disabled" | "error" | "unavailable" | typeof NOT_OBSERVED_STATUS;
    readonly label: string;
    readonly nextEnabled: boolean;
    readonly actionLabel: string;
} {
    switch (state) {
        case "active": {
            return {
                pillState: "on",
                badgeStatus: "active",
                label: "Active",
                nextEnabled: false,
                actionLabel: "Disable"
            };
        }
        case "disabled_manually": {
            return {
                pillState: "off",
                badgeStatus: "disabled",
                label: "Disabled (Manual)",
                nextEnabled: true,
                actionLabel: "Enable"
            };
        }
        case "disabled_inactivity": {
            return {
                pillState: "off",
                badgeStatus: "disabled",
                label: "Disabled (Inactivity)",
                nextEnabled: true,
                actionLabel: "Enable"
            };
        }
        case "deleted": {
            return {
                pillState: "unknown",
                badgeStatus: "error",
                label: "Deleted",
                nextEnabled: true,
                actionLabel: "Enable"
            };
        }
        case "unavailable":
        case undefined: {
            return {
                pillState: "unknown",
                badgeStatus: "unavailable",
                label: "Unavailable",
                nextEnabled: true,
                actionLabel: "Enable"
            };
        }
        default: {
            return {
                pillState: "unknown",
                badgeStatus: NOT_OBSERVED_STATUS,
                label: NOT_OBSERVED_LABEL,
                nextEnabled: true,
                actionLabel: "Enable"
            };
        }
    }
}

/**
Interactive enable/disable control for one GitHub Actions workflow.
Posts a bounded same-origin form to `/api/github/workflows/{workflowId}` and
never applies optimistic state; the reloaded page displays the server-confirmed
GitHub state.
*/
export function GithubWorkflowEnablementControl({
    workflow,
    runtimeFactsAvailable,
    capability,
    returnTo
}: {
    readonly workflow: GithubWorkflowDefinition;
    readonly runtimeFactsAvailable: boolean;
    readonly capability: ControlApiGithubWriteCapability | undefined;
    readonly returnTo: string;
}): React.JSX.Element {
    const observedState = runtimeFactsAvailable ? workflow.actionsState : "unavailable";
    const presentation = workflowStatePresentation(observedState);
    const mutableState = runtimeFactsAvailable && isMutableState(observedState) ? observedState : null;
    const canMutate = Boolean(mutableState !== null && capability?.available);

    if (!canMutate) {
        return React.createElement(
            "div",
            { className: "inline-flex flex-col items-start gap-1" },
            React.createElement(StatusBadge, {
                status: presentation.badgeStatus,
                label: presentation.label
            }),
            runtimeFactsAvailable && mutableState !== null && capability?.reason
                ? React.createElement("span", { className: MUTED_META_CLASS, role: "note" }, capability.reason)
                : null
        );
    }

    const workflowLabel = workflow.name ?? workflow.id;
    const accessibleName = namedAfterVisible(presentation.label, `${presentation.actionLabel} workflow ${workflowLabel}`);

    return React.createElement(
        "form",
        {
            role: "group",
            method: "POST",
            action: `/api/github/workflows/${encodeURIComponent(workflow.id)}`,
            className: "inline-flex",
            "data-enablement-form": "github-workflow"
        },
        React.createElement("input", { type: "hidden", name: "workflowId", value: workflow.id }),
        React.createElement("input", { type: "hidden", name: "enabled", value: String(presentation.nextEnabled) }),
        React.createElement("input", { type: "hidden", name: "expectedState", value: mutableState! }),
        React.createElement("input", { type: "hidden", name: "returnTo", value: returnTo }),
        React.createElement(
            "button",
            {
                type: "submit",
                "aria-label": accessibleName,
                title: accessibleName,
                "data-enablement": "github-workflow",
                "data-enablement-target": workflow.id,
                "data-status": presentation.badgeStatus,
                className: `${STATE_PILL_BUTTON_CLASS} ${STATE_PILL_TONE_CLASS[presentation.pillState]}`
            },
            presentation.label
        )
    );
}

/**
Interactive enable/disable control for one AutoDev-managed job in
`.github/workflows/weights.json`.
*/
export function GithubManagedJobEnablementControl({
    job,
    revision,
    capability,
    returnTo
}: {
    readonly job: ControlApiGithubManagedJob;
    readonly revision: string | null;
    readonly capability: ControlApiGithubWriteCapability | undefined;
    readonly returnTo: string;
}): React.JSX.Element {
    const label = job.enabled ? "Enabled" : "Disabled";
    const isNextEnabled = !job.enabled;
    const actionLabel = isNextEnabled ? "Enable" : "Disable";
    const pillState = job.enabled ? "on" : "off";
    const canMutate = Boolean(revision && capability?.available);

    if (!canMutate) {
        return React.createElement(
            "div",
            { className: "inline-flex flex-col items-start gap-1" },
            React.createElement(StatusBadge, {
                status: job.enabled ? "enabled" : "disabled",
                label
            }),
            capability?.reason ? React.createElement("span", { className: MUTED_META_CLASS, role: "note" }, capability.reason) : null
        );
    }

    const accessibleName = namedAfterVisible(label, `${actionLabel} managed job ${job.name}`);

    return React.createElement(
        "form",
        {
            role: "group",
            method: "POST",
            action: `/api/github/jobs/${encodeURIComponent(job.id)}`,
            className: "inline-flex",
            "data-enablement-form": "github-managed-job"
        },
        React.createElement("input", { type: "hidden", name: "jobId", value: job.id }),
        React.createElement("input", { type: "hidden", name: "enabled", value: String(isNextEnabled) }),
        React.createElement("input", { type: "hidden", name: "expectedRevision", value: revision! }),
        React.createElement("input", { type: "hidden", name: "returnTo", value: returnTo }),
        React.createElement(
            "button",
            {
                type: "submit",
                "aria-label": accessibleName,
                title: accessibleName,
                "data-enablement": "github-managed-job",
                "data-enablement-target": job.id,
                "data-status": job.enabled ? "enabled" : "disabled",
                className: `${STATE_PILL_BUTTON_CLASS} ${STATE_PILL_TONE_CLASS[pillState]}`
            },
            label
        )
    );
}
