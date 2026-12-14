"use client";

import {
    assertWorkspacePlaytestApproval,
    CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID,
    type ControlApiWorkspacePlaytestApprovalResponse,
    type ControlApiWorkspaceRecord,
    isRecord,
    type ReconciliationView,
    type WorkspacePlaytestApproval
} from "@simulatorlife/autodev-core";
import React from "react";

import { CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { ENTITY_EYEBROW_CLASS, EntityTitle, SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { LiveCountRefresh } from "../../components/navigation/LiveCountRefresh.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { ControlFailureNotice, isControlRefusalReason } from "../../components/status/ControlFailureNotice.ts";
import { ReconciliationPanel } from "../../components/status/ConvergenceBadge.ts";
import { StatusBadge } from "../../components/status/StatusBadge.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { workspacePath } from "../../lib/routes.ts";
import { workspaceApprovalBadgeLabel, workspaceApprovalBadgeVariant, workspaceApprovalStatus } from "./approval-status.ts";
import { workspaceConfigSaveNotice, type WorkspaceConfigSaveOutcome } from "./config.ts";
import { WORKSPACE_PLAYTEST_LIMIT_FIELDS } from "./limits-fields.ts";
import { workspaceAvailabilityBadgeLabel, workspaceAvailabilityBadgeVariant } from "./workspace-health.ts";
import { WorkspaceConfigForm } from "./WorkspaceConfigForm.ts";
import { WorkspacePlaytestApprovalForm } from "./WorkspacePlaytestApprovalForm.ts";
import { WorkspacePlaytestRevokeForm } from "./WorkspacePlaytestRevokeForm.ts";
import { WorkspaceRequestCell, WorkspaceRequestTelemetryProvider } from "./WorkspaceRequestTelemetry.ts";
import {
    type ConsoleWorkspaceVisualPlaytestTargetApproval,
    WorkspaceVisualPlaytestTargetManager,
    type WorkspaceVisualTargetUnavailable
} from "./WorkspaceVisualPlaytestTargetManager.ts";

interface WorkspaceApprovalUnavailable {
    readonly code: string;
    readonly message: string;
}

export interface WorkspaceDetailViewProperties {
    readonly workspace: ControlApiWorkspaceRecord;
    /**
  `null` when read, but no approval has ever been granted.
  */
    readonly approval: WorkspacePlaytestApproval | null;
    /**
  Set instead of `approval` when the Control API read itself failed.
  */
    readonly approvalUnavailable?: WorkspaceApprovalUnavailable | undefined;
    readonly visualTargets?: readonly ConsoleWorkspaceVisualPlaytestTargetApproval[] | null | undefined;
    readonly visualTargetsUnavailable?: WorkspaceVisualTargetUnavailable | undefined;
    /**
  This workspace's logical-request count over the last 24 hours.
  
  `undefined` when the page could not resolve the workspace's reading at
  all; the three states it can carry are the three the list's Requests
  column renders.
  */
    readonly controlFailed?: boolean | undefined;
    readonly refusal?: React.ComponentProps<typeof ControlFailureNotice>["refusal"] | undefined;
    /**
  The revision the canonical catalog was read at.
  
  It is the handle a write is compared against, so the configuration
  control carries it: a write decided on a catalog that has since moved is
  refused rather than applied over the newer catalog.
  */
    readonly revision?: string | null | undefined;
    /**
  The status of the canonical catalog the read came from.
  */
    readonly catalogStatus?: "valid" | "invalid" | "unavailable" | undefined;
    /**
  The Runtime's desired-vs-actual view of the canonical catalog.
  
  The catalog is the configuration this page edits, so the page shows what
  the Runtime observed about it: converged, pending or not observed, with
  the operation history behind it. The Runtime derives it, so the page
  renders the Runtime's verdict rather than deciding one of its own.
  */
    readonly reconciliation?: ReconciliationView | undefined;
    /**
  How the last write to this workspace's configuration ended.
  */
    readonly saveOutcome?: WorkspaceConfigSaveOutcome | undefined;
}

function IdentityPanel({ approval }: { readonly approval: WorkspacePlaytestApproval }): React.JSX.Element {
    return React.createElement(
        DetailGrid,
        { columns: 2, label: "Approved identity and command" },
        React.createElement(DetailValue, { label: "Checkout root" }, approval.checkoutRoot),
        React.createElement(DetailValue, { label: "Working directory" }, approval.workingDirectory),
        React.createElement(DetailValue, { label: "Build" }, "Latest commit of the checkout, resolved at each batch start"),
        React.createElement(DetailValue, { label: "Adapter image digest" }, approval.adapterImageDigest),
        React.createElement(DetailValue, { label: "Adapter command", rowClassName: "sm:col-span-2" }, approval.adapterCommand.join(" ")),
        React.createElement(DetailValue, { label: "Allowed scenarios" }, approval.allowedScenarios.join(", ")),
        React.createElement(DetailValue, { label: "Allowed policies" }, approval.allowedPolicies.join(", ")),
        React.createElement(DetailValue, { label: "Retention" }, `${approval.retentionDays} days`),
        React.createElement(DetailValue, { label: "Issue reporting" }, approval.issueReporting),
        React.createElement(DetailValue, { label: "Human study" }, approval.humanStudyAllowed ? "Allowed" : "Not allowed"),
        React.createElement(DetailValue, { label: "Approved" }, `${approval.approvedAt} by ${approval.approvedBy}`)
    );
}

function LimitsPanel({ approval }: { readonly approval: WorkspacePlaytestApproval }): React.JSX.Element {
    return React.createElement(
        DetailGrid,
        { columns: 3, label: "Approved resource limits" },
        ...WORKSPACE_PLAYTEST_LIMIT_FIELDS.map((field) =>
            React.createElement(DetailValue, { key: field.name, label: field.label }, String(approval.limits[field.name]))
        )
    );
}

/**
The facts beside one workspace's canonical configuration.

The configuration itself is edited by the control above this grid, so the
grid holds the facts the control does not own: the runtime's own answer
about the workspace is a separate authority from the configuration, and the
panel keeps them apart -- an unobserved workspace is missing evidence
rather than an idle one.
*/
function ConfigPanel({ workspace }: { readonly workspace: ControlApiWorkspaceRecord }): React.JSX.Element {
    const availabilityBadge = React.createElement(StatusBadge, {
        status: workspaceAvailabilityBadgeVariant(workspace.runtime),
        label: workspaceAvailabilityBadgeLabel(workspace.runtime)
    });
    const requestCell = React.createElement(WorkspaceRequestCell, {
        workspaceId: workspace.id
    });
    return React.createElement(
        DetailGrid,
        { columns: 2, label: "Workspace facts" },
        React.createElement(DetailValue, { label: "Runtime availability" }, availabilityBadge),
        React.createElement(
            DetailValue,
            { label: "Requests (24h)" },
            // The same reading the list row shows, read by the browser and rendered
            // by the same vocabulary, so the two surfaces cannot drift into
            // different words for the same fact.
            React.createElement(WorkspaceRequestTelemetryProvider, {
                workspaceIds: [workspace.id],
                children: requestCell
            })
        )
    );
}

function RevocationNotice({ approval }: { readonly approval: WorkspacePlaytestApproval }): React.JSX.Element {
    return React.createElement(
        DetailGrid,
        { columns: 3, label: "Revocation" },
        React.createElement(DetailValue, { label: "Revoked" }, `${approval.revokedAt ?? ""} by ${approval.revokedBy ?? ""}`),
        React.createElement(DetailValue, { label: "Reason" }, approval.revocationReason ?? "")
    );
}

function DisabledApprovalNotice(): React.JSX.Element {
    return React.createElement(
        "p",
        {
            className: CALLOUT_WARNING_CLASS,
            "data-workspace-approval-blocked": "disabled",
            role: "status"
        },
        "This workspace is disabled. A disabled workspace cannot receive a new playtesting approval; re-enable it in configuration first."
    );
}

function ApprovalUnavailableNotice({ unavailable }: { readonly unavailable: WorkspaceApprovalUnavailable }): React.JSX.Element {
    return React.createElement(
        "p",
        {
            className: CALLOUT_WARNING_CLASS,
            role: "alert",
            "data-workspace-approval-unavailable": unavailable.code
        },
        `Playtesting approval status could not be loaded (${unavailable.code}): ${unavailable.message}`
    );
}

function approvalStateFromResponse(value: unknown, workspaceId: string): ControlApiWorkspacePlaytestApprovalResponse | null {
    if (
        !isRecord(value) ||
        value.schema !== CONTROL_API_WORKSPACE_PLAYTEST_APPROVAL_SCHEMA_ID ||
        value.workspaceId !== workspaceId ||
        typeof value.workspaceEnabled !== "boolean"
    ) {
        return null;
    }
    if (value.approval !== null) {
        try {
            assertWorkspacePlaytestApproval(value.approval);
        } catch {
            return null;
        }
        if (value.approval.workspaceId !== workspaceId) return null;
    }
    return value as unknown as ControlApiWorkspacePlaytestApprovalResponse;
}

function approvalMutationResult(
    value: unknown,
    workspaceId: string
): {
    readonly kind: "ok" | "refused";
    readonly state: ControlApiWorkspacePlaytestApprovalResponse | null;
    readonly refusal?: React.ComponentProps<typeof ControlFailureNotice>["refusal"];
} | null {
    if (!isRecord(value)) return null;
    if (value.kind === "ok") {
        const state = approvalStateFromResponse(value.data, workspaceId);
        return state === null ? null : { kind: "ok", state };
    }
    if (value.kind !== "refused") return null;
    const state = value.currentApproval === undefined ? null : approvalStateFromResponse(value.currentApproval, workspaceId);
    if (state === null && value.currentApproval !== undefined) return null;
    const refusal = isControlRefusalReason(value.refusal) ? value.refusal : undefined;
    return {
        kind: "refused",
        state,
        ...(refusal !== undefined && { refusal })
    };
}

export function WorkspaceDetailView({
    workspace,
    approval,
    approvalUnavailable,
    visualTargets,
    visualTargetsUnavailable,
    controlFailed,
    refusal,
    revision = null,
    catalogStatus = "valid",
    reconciliation,
    saveOutcome
}: WorkspaceDetailViewProperties): React.JSX.Element {
    const [currentApproval, setCurrentApproval] = React.useState(approval);
    const [currentWorkspaceEnabled, setCurrentWorkspaceEnabled] = React.useState(workspace.enabled);
    const [currentUnavailable, setCurrentUnavailable] = React.useState(approvalUnavailable);
    const [currentControlFailed, setCurrentControlFailed] = React.useState(controlFailed === true);
    const [currentRefusal, setCurrentRefusal] = React.useState(refusal);
    const [pending, setPending] = React.useState(false);
    const pendingMutationReference = React.useRef(false);
    const [announcement, setAnnouncement] = React.useState("");

    React.useEffect(() => {
        setCurrentApproval(approval);
        setCurrentWorkspaceEnabled(workspace.enabled);
        setCurrentUnavailable(approvalUnavailable);
        setCurrentControlFailed(controlFailed === true);
        setCurrentRefusal(refusal);
    }, [workspace.id, workspace.enabled, approval, approvalUnavailable, controlFailed, refusal]);

    const submitMutation: React.FormEventHandler<HTMLFormElement> = (event) => {
        event.preventDefault();
        if (pendingMutationReference.current) return;
        pendingMutationReference.current = true;
        const form = event.currentTarget;
        const body = new URLSearchParams();
        const formData = new FormData(form);
        for (const [name, value] of formData) {
            if (typeof value === "string") body.append(name, value);
        }
        setPending(true);
        setAnnouncement("");
        setCurrentControlFailed(false);
        setCurrentRefusal(undefined);

        void (async () => {
            try {
                const response = await fetch(form.action, {
                    method: "POST",
                    credentials: "same-origin",
                    headers: {
                        accept: "application/json",
                        "content-type": "application/x-www-form-urlencoded"
                    },
                    body: body.toString()
                });
                const isRevocation = form.dataset.workspaceRevokeForm !== undefined;
                const raw: unknown = await response.json();
                const result = approvalMutationResult(raw, workspace.id);
                if (result === null) {
                    throw new TypeError("Workspace approval route returned an invalid state.");
                }
                if (response.ok && result.kind === "ok") {
                    if (result.state === null || result.state.approval === null) {
                        throw new TypeError("Workspace mutation response omitted its approval.");
                    }
                    const isApprovalIsRevoked = result.state.approval.revokedAt !== null;
                    if (isApprovalIsRevoked !== isRevocation) {
                        throw new TypeError("Workspace mutation response has the wrong approval state.");
                    }
                    setCurrentApproval(result.state.approval);
                    setCurrentWorkspaceEnabled(result.state.workspaceEnabled);
                    setCurrentUnavailable(undefined);
                    setAnnouncement(isRevocation ? "Playtesting approval was revoked." : "Playtesting approval is active.");
                    return;
                }
                if (result.state !== null) {
                    setCurrentApproval(result.state.approval);
                    setCurrentWorkspaceEnabled(result.state.workspaceEnabled);
                    setCurrentUnavailable(undefined);
                }
                setCurrentControlFailed(true);
                setCurrentRefusal(result.refusal);
                setAnnouncement("Playtesting approval could not be confirmed.");
            } catch {
                setCurrentControlFailed(true);
                setCurrentRefusal(undefined);
                setAnnouncement("Playtesting approval could not be confirmed. Check the current state before retrying.");
            } finally {
                pendingMutationReference.current = false;
                setPending(false);
            }
        })();
    };

    const status = currentUnavailable === undefined ? workspaceApprovalStatus(currentApproval) : "unavailable";

    const usageHref = `/usage?range=24H&workspace=${encodeURIComponent(workspace.id)}`;
    const usageLink = React.createElement(NavigationLink, { href: usageHref, className: ACTION_LINK_CLASS }, "View usage & changes");
    const identityHeader = React.createElement(
        "div",
        null,
        React.createElement("p", { className: ENTITY_EYEBROW_CLASS }, "Workspace"),
        React.createElement(EntityTitle, undefined, workspace.id),
        React.createElement("div", { className: "mt-1" }, usageLink)
    );
    const workspaceStatusBadge = React.createElement(StatusBadge, {
        status: "configured",
        label: currentWorkspaceEnabled ? "Enabled" : "Disabled"
    });
    const workspaceConfigBody = React.createElement(
        "div",
        { className: "mt-3 flex flex-col gap-4" },
        React.createElement(WorkspaceConfigForm, {
            workspace,
            revision,
            catalogStatus,
            returnTo: workspacePath(workspace.id)
        }),
        React.createElement(ConfigPanel, { workspace })
    );
    const approvalHeader = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-3" },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Playtesting approval"),
        React.createElement(StatusBadge, {
            status: workspaceApprovalBadgeVariant(status),
            label: workspaceApprovalBadgeLabel(status)
        })
    );

    let approvalBody: React.ReactNode;
    if (currentUnavailable !== undefined) {
        approvalBody = React.createElement(ApprovalUnavailableNotice, {
            unavailable: currentUnavailable
        });
    } else if (currentApproval === null) {
        approvalBody = React.createElement(
            React.Fragment,
            null,
            React.createElement(
                "p",
                {
                    className: MUTED_META_CLASS,
                    "data-workspace-approval-state": "none"
                },
                "No playtesting approval has been granted for this workspace."
            ),
            currentWorkspaceEnabled
                ? React.createElement(WorkspacePlaytestApprovalForm, {
                      key: `${workspace.id}:none`,
                      workspaceId: workspace.id,
                      priorApproval: null,
                      pending,
                      onSubmit: submitMutation
                  })
                : React.createElement(DisabledApprovalNotice)
        );
    } else if (currentApproval.revokedAt === null) {
        approvalBody = React.createElement(
            React.Fragment,
            null,
            currentWorkspaceEnabled
                ? null
                : React.createElement(
                      "p",
                      {
                          className: CALLOUT_WARNING_CLASS,
                          role: "status",
                          "data-workspace-approval-blocked": "disabled-active"
                      },
                      "This workspace is disabled. Its approval record remains active, but the disabled workspace cannot run Playtests; re-enable the workspace or revoke the approval."
                  ),
            React.createElement(IdentityPanel, { approval: currentApproval }),
            React.createElement(LimitsPanel, { approval: currentApproval }),
            React.createElement(
                "div",
                {
                    className: "mt-2",
                    "data-workspace-approval-state": "active"
                },
                React.createElement(WorkspacePlaytestRevokeForm, {
                    key: `${workspace.id}:${currentApproval.revision}`,
                    workspaceId: workspace.id,
                    approval: currentApproval,
                    pending,
                    onSubmit: submitMutation
                })
            )
        );
    } else {
        approvalBody = React.createElement(
            React.Fragment,
            null,
            React.createElement(
                "p",
                {
                    className: MUTED_META_CLASS,
                    "data-workspace-approval-state": "revoked"
                },
                "The most recent playtesting approval for this workspace was revoked."
            ),
            React.createElement(IdentityPanel, { approval: currentApproval }),
            React.createElement(LimitsPanel, { approval: currentApproval }),
            React.createElement(RevocationNotice, { approval: currentApproval }),
            React.createElement(
                "div",
                { className: "mt-2" },
                currentWorkspaceEnabled
                    ? React.createElement(WorkspacePlaytestApprovalForm, {
                          key: `${workspace.id}:${currentApproval.revision}`,
                          workspaceId: workspace.id,
                          priorApproval: currentApproval,
                          pending,
                          onSubmit: submitMutation
                      })
                    : React.createElement(DisabledApprovalNotice)
            )
        );
    }

    return React.createElement(
        PageBody,
        { feature: "workspace-detail" },
        React.createElement(LiveCountRefresh),
        React.createElement(
            "section",
            { className: DETAIL_PANEL_CLASS },
            React.createElement("div", { className: "flex flex-wrap items-start justify-between gap-4" }, identityHeader, workspaceStatusBadge)
        ),
        currentControlFailed ? React.createElement(ControlFailureNotice, { refusal: currentRefusal }) : null,
        React.createElement(
            "p",
            {
                role: "status",
                "aria-live": "polite",
                "data-workspace-approval-announcement": true
            },
            announcement
        ),
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "data-section": "workspace-configuration"
            },
            React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Configuration"),
            workspaceConfigSaveNotice(saveOutcome, workspace.id),
            reconciliation === undefined
                ? null
                : React.createElement(ReconciliationPanel, {
                      status: reconciliation.status,
                      history: reconciliation.history
                  }),
            workspaceConfigBody
        ),
        React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "data-section": "workspace-playtesting-approval"
            },
            approvalHeader,
            React.createElement("div", { className: "mt-3 flex flex-col gap-4" }, approvalBody)
        ),
        React.createElement(WorkspaceVisualPlaytestTargetManager, {
            workspaceId: workspace.id,
            workspaceEnabled: currentWorkspaceEnabled,
            initialTargets: visualTargets ?? [],
            ...(visualTargetsUnavailable !== undefined && {
                unavailable: visualTargetsUnavailable
            })
        })
    );
}
