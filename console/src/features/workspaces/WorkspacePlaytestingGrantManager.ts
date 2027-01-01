"use client";

/**
Approves, shows and revokes the one Playtesting grant a workspace has. The
panel renders only what the Runtime confirmed.
*/
import {
    assertWorkspacePlaytestingGrant,
    isRecord,
    WORKSPACE_PLAYTESTING_EVIDENCE_RETENTION_DAYS_BOUNDS,
    type WorkspacePlaytestingGrant,
    type WorkspacePlaytestingInputKind,
    type WorkspacePlaytestingIssueReporting,
    type WorkspacePlaytestingLimits
} from "@simulatorlife/autodev-core";
import React, { useEffect, useState } from "react";

import { Button } from "../../components/forms/Button.ts";
import { CheckboxField } from "../../components/forms/CheckboxField.ts";
import { SELECT_CONTROL_BLOCK_WRAPPER_CLASS, SelectChevron } from "../../components/forms/SelectChevron.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS, PANEL_GROUP_CLASS } from "../../components/layout/Panel.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { ControlFailureNotice, type ControlFailureNoticeProperties, isControlRefusalReason } from "../../components/status/ControlFailureNotice.ts";
import { StatusBadge } from "../../components/status/StatusBadge.ts";
import { SELECT_CONTROL_CLASS, TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MONO_META_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { workspacePath, workspacePlaytestingGrantPath, workspacePlaytestingGrantRevocationPath } from "../../lib/routes.ts";
import { playtestingLimitEntries, PlaytestingLimitFields, readPlaytestingLimits } from "./PlaytestingLimitFields.ts";

export interface WorkspacePlaytestingGrantUnavailable {
    readonly code: string;
    readonly message: string;
}

/**
The limits an empty form starts from. They authorize nothing until an operator
approves them.
*/
const STARTING_LIMITS: WorkspacePlaytestingLimits = {
    episodeCount: 1,
    wallTimeMs: 120_000,
    inputsPerEpisode: 80,
    toolCallsPerEpisode: 200,
    modelCostUsdCentsPerEpisode: 100,
    artifactBytesPerEpisode: 64 * 1024 * 1024,
    launchAttemptsPerEpisode: 2
};
const STARTING_RETENTION_DAYS = 14;

const INPUT_KIND_LABELS: Readonly<Record<WorkspacePlaytestingInputKind, string>> = {
    keyboard: "Keyboard",
    pointer: "Mouse / pointer"
};

const ISSUE_REPORTING_LABELS: Readonly<Record<WorkspacePlaytestingIssueReporting, string>> = {
    off: "Off",
    review: "Draft issues for review"
};

type ControlRefusalReason = NonNullable<ControlFailureNoticeProperties["refusal"]>;
type GrantFailure = { readonly refusal: ControlRefusalReason } | { readonly message: string };

/**
The workspace's grant as a response carries it, which is itself null when the
workspace has none; null when the body is not one this page can trust.
*/
function grantReadFromResponse(value: unknown, workspaceId: string): { readonly grant: WorkspacePlaytestingGrant | null } | null {
    if (!isRecord(value) || value.workspaceId !== workspaceId) return null;
    const { grant } = value;
    if (grant === null) return { grant };
    try {
        assertWorkspacePlaytestingGrant(grant);
    } catch {
        return null;
    }
    return grant.workspaceId === workspaceId ? { grant } : null;
}

const GRANT_MUTATION_MAX_BYTES = 64 * 1024;
const GRANT_MUTATION_TIMEOUT_MS = 10_000;

async function submitGrantMutation(
    url: string,
    body: URLSearchParams,
    workspaceId: string
): Promise<{ readonly read: ReturnType<typeof grantReadFromResponse>; readonly failure: GrantFailure | null }> {
    let payload: unknown;
    let isOk: boolean;
    try {
        const response = await fetch(url, {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
            body
        });
        isOk = response.ok;
        const bodyRead = await readBoundedJsonResponse(response, {
            maxBytes: GRANT_MUTATION_MAX_BYTES,
            timeoutMs: GRANT_MUTATION_TIMEOUT_MS,
            label: "Workspace playtesting grant response"
        });
        payload = bodyRead.kind === "ok" ? bodyRead.data : null;
    } catch {
        return { read: null, failure: { message: "The request did not get an answer. Reload this page to see the grant in force." } };
    }
    const answer = isRecord(payload) ? payload : {};
    const read = grantReadFromResponse(isOk ? answer.data : answer.current, workspaceId);
    if (!isOk) return { read, failure: { refusal: isControlRefusalReason(answer.refusal) ? answer.refusal : "runtime_refused" } };
    const unreadable = { message: "The Runtime's answer could not be read. Reload this page to see the grant in force." };
    return { read, failure: read === null ? unreadable : null };
}

function permitted(isPermitted: boolean): string {
    return isPermitted ? "Permitted" : "Not permitted";
}

/**
Who did something to the grant, and when.
*/
function grantEvent(label: string, at: string | null, by: string | null): React.JSX.Element {
    return React.createElement(React.Fragment, null, React.createElement(InstantDisplay, { value: at, label }), ` by ${String(by)}`);
}

function GrantSummary({ grant }: { readonly grant: WorkspacePlaytestingGrant }): React.JSX.Element {
    const isActive = grant.revokedAt === null;
    const values: readonly { readonly label: string; readonly value: React.ReactNode }[] = [
        ...playtestingLimitEntries(grant.limits),
        { label: "Inputs", value: grant.inputKinds.map((kind) => INPUT_KIND_LABELS[kind]).join(", ") },
        { label: "Games already served at a URL", value: permitted(grant.allowRunningUrl) },
        { label: "Package registry during install", value: permitted(grant.allowRegistryInstall) },
        { label: "Evidence kept", value: `${String(grant.evidenceRetentionDays)} days` },
        { label: "Issue reporting", value: ISSUE_REPORTING_LABELS[grant.issueReporting] },
        { label: "Approved", value: grantEvent("Approved", grant.approvedAt, grant.approvedBy) }
    ];
    const identity = React.createElement("p", { className: `break-all ${MONO_META_CLASS}` }, `${grant.grantId} · revision ${String(grant.revision)}`);
    const terms = values.map(({ label, value }) =>
        React.createElement(DetailValue, { key: label, label, valueClassName: `${MUTED_BODY_CLASS} break-words` }, value)
    );
    return React.createElement(
        "div",
        { className: `${PANEL_GROUP_CLASS} mt-3`, "data-playtesting-grant": grant.grantId, "data-approval-state": isActive ? "active" : "revoked" },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-start justify-between gap-3" },
            identity,
            React.createElement(StatusBadge, { status: isActive ? "ready" : "unavailable", label: isActive ? "Approved" : "Revoked" })
        ),
        isActive
            ? React.createElement(DetailGrid, { columns: 2, className: "mt-3", label: "Playtesting grant" }, ...terms)
            : React.createElement(
                  "p",
                  { className: `${MUTED_BODY_CLASS} mt-2` },
                  "Revoked ",
                  grantEvent("Revoked", grant.revokedAt, grant.revokedBy),
                  `: ${String(grant.revocationReason)}`
              )
    );
}

function GrantRevocationForm({ pending, onRevoke }: { readonly pending: boolean; readonly onRevoke: (reason: string) => void }): React.JSX.Element {
    const reasonField = React.createElement(
        "label",
        { className: `flex min-w-64 flex-1 flex-col gap-1 ${MUTED_META_CLASS}` },
        "Reason",
        React.createElement("input", { className: TEXT_CONTROL_CLASS, name: "reason", maxLength: 1024, required: true, autoComplete: "off" })
    );
    return React.createElement(
        "details",
        { className: "mt-3 rounded-md border border-error/60 p-3", "data-playtesting-grant-revoke": "true" },
        React.createElement("summary", { className: "cursor-pointer text-sm font-medium text-error" }, "Revoke grant"),
        React.createElement(
            "form",
            {
                className: "mt-3 flex flex-wrap items-end gap-3",
                "aria-label": "Revoke Playtesting grant",
                onSubmit: (event: React.FormEvent<HTMLFormElement>) => {
                    event.preventDefault();
                    const reason = new FormData(event.currentTarget).get("reason");
                    if (typeof reason === "string" && reason.trim().length > 0) onRevoke(reason.trim());
                }
            },
            reasonField,
            React.createElement(
                Button,
                { type: "submit", variant: "destructive", disabled: pending, busy: pending },
                pending ? "Revoking…" : "Confirm revocation"
            )
        ),
        React.createElement("p", { className: `${MUTED_META_CLASS} mt-2` }, "Queued and running playtests stop, and no further input is sent.")
    );
}

function IssueReportingField({ value }: { readonly value: WorkspacePlaytestingIssueReporting }): React.JSX.Element {
    const options = (["off", "review"] as const).map((mode) =>
        React.createElement("option", { key: mode, value: mode }, ISSUE_REPORTING_LABELS[mode])
    );
    return React.createElement(
        "label",
        { className: `flex flex-col gap-1 ${MUTED_META_CLASS}` },
        "Issue reporting",
        React.createElement(
            "span",
            { className: SELECT_CONTROL_BLOCK_WRAPPER_CLASS },
            React.createElement("select", { className: `${SELECT_CONTROL_CLASS} w-full`, name: "issueReporting", defaultValue: value }, ...options),
            React.createElement(SelectChevron)
        ),
        React.createElement("span", null, "Recorded, not acted on yet")
    );
}

function CheckboxGroup({ legend, children }: { readonly legend: string; readonly children?: React.ReactNode }): React.JSX.Element {
    const heading = React.createElement("legend", { className: MUTED_META_CLASS }, legend);
    return React.createElement("fieldset", { className: "flex flex-col gap-2" }, heading, children);
}

function InputKindsField({ approved }: { readonly approved: readonly WorkspacePlaytestingInputKind[] }): React.JSX.Element {
    const kinds = (["keyboard", "pointer"] as const).map((kind) =>
        React.createElement(CheckboxField, {
            key: kind,
            name: "inputKinds",
            value: kind,
            label: INPUT_KIND_LABELS[kind],
            defaultChecked: approved.includes(kind)
        })
    );
    return React.createElement(CheckboxGroup, { legend: "Inputs the player may use" }, kinds);
}

function PermissionsField({ previous }: { readonly previous: WorkspacePlaytestingGrant | null }): React.JSX.Element {
    return React.createElement(
        CheckboxGroup,
        { legend: "Also permit" },
        React.createElement(CheckboxField, {
            name: "allowRunningUrl",
            label: "Playing a game already served at a URL. Only an operator can start one.",
            align: "start",
            defaultChecked: previous?.allowRunningUrl ?? false
        }),
        React.createElement(CheckboxField, {
            name: "allowRegistryInstall",
            label: "Reaching the package registry while installing the game. Recorded, not used yet.",
            align: "start",
            defaultChecked: previous?.allowRegistryInstall ?? false
        })
    );
}

function EvidenceRetentionField({ days }: { readonly days: number }): React.JSX.Element {
    const [shortest, longest] = WORKSPACE_PLAYTESTING_EVIDENCE_RETENTION_DAYS_BOUNDS;
    const control = React.createElement("input", {
        className: TEXT_CONTROL_CLASS,
        type: "number",
        name: "evidenceRetentionDays",
        min: shortest,
        max: longest,
        required: true,
        defaultValue: String(days)
    });
    return React.createElement("label", { className: `flex flex-col gap-1 ${MUTED_META_CLASS}` }, "Keep evidence for (days)", control);
}

/**
The terms an empty form starts from, or the ones the last grant had.
*/
function GrantTermsFields({ previous }: { readonly previous: WorkspacePlaytestingGrant | null }): React.JSX.Element {
    const permissions = React.createElement(
        "div",
        { className: "grid gap-3 md:grid-cols-2" },
        React.createElement(InputKindsField, { approved: previous?.inputKinds ?? ["keyboard", "pointer"] }),
        React.createElement(PermissionsField, { previous }),
        React.createElement(EvidenceRetentionField, { days: previous?.evidenceRetentionDays ?? STARTING_RETENTION_DAYS }),
        React.createElement(IssueReportingField, { value: previous?.issueReporting ?? "off" })
    );
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(PlaytestingLimitFields, { limits: previous?.limits ?? STARTING_LIMITS }),
        permissions
    );
}

function GrantApprovalForm({
    previous,
    workspaceEnabled,
    pending,
    onSubmit
}: {
    readonly previous: WorkspacePlaytestingGrant | null;
    readonly workspaceEnabled: boolean;
    readonly pending: boolean;
    readonly onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}): React.JSX.Element {
    return React.createElement(
        "form",
        {
            className: `mt-4 grid gap-4 ${PANEL_GROUP_CLASS}`,
            onSubmit,
            "aria-label": "Approve Playtesting grant",
            "data-playtesting-grant-approval-form": "true"
        },
        React.createElement(GrantTermsFields, { previous }),
        workspaceEnabled
            ? null
            : React.createElement(
                  "p",
                  { className: MUTED_META_CLASS, role: "status" },
                  "This workspace is disabled. Enable it before approving a Playtesting grant."
              ),
        React.createElement(
            Button,
            {
                className: "min-h-11 justify-self-start",
                disabled: pending || !workspaceEnabled,
                busy: pending,
                type: "submit",
                variant: "primary"
            },
            pending ? "Approving…" : "Approve grant"
        )
    );
}

function GrantUnavailableNotice({ unavailable }: { readonly unavailable: WorkspacePlaytestingGrantUnavailable }): React.JSX.Element {
    return React.createElement(
        "div",
        {
            className: "mt-3 rounded-lg border border-warning/40 bg-surface-raised p-4",
            role: "status",
            "data-playtesting-grant-unavailable": unavailable.code
        },
        React.createElement("p", { className: "font-medium" }, "The Playtesting grant could not be read"),
        React.createElement("p", { className: `${MUTED_META_CLASS} mt-1` }, unavailable.message)
    );
}

function GrantFailureNotice({ failure }: { readonly failure: GrantFailure }): React.JSX.Element {
    return "refusal" in failure
        ? React.createElement(ControlFailureNotice, { refusal: failure.refusal })
        : React.createElement("p", { className: "text-sm text-error", role: "alert" }, failure.message);
}

export function WorkspacePlaytestingGrantManager({
    workspaceId,
    workspaceEnabled,
    initialGrant,
    unavailable
}: {
    readonly workspaceId: string;
    readonly workspaceEnabled: boolean;
    readonly initialGrant: WorkspacePlaytestingGrant | null;
    readonly unavailable?: WorkspacePlaytestingGrantUnavailable | undefined;
}): React.JSX.Element {
    const [grant, setGrant] = useState(initialGrant);
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState<GrantFailure | null>(null);
    const [announcement, setAnnouncement] = useState("");
    useEffect(() => setGrant(initialGrant), [initialGrant]);

    async function mutate(url: string, body: URLSearchParams, success: string): Promise<void> {
        setPending(true);
        setFailure(null);
        setAnnouncement("");
        const result = await submitGrantMutation(url, body, workspaceId);
        if (result.read !== null) setGrant(result.read.grant);
        setFailure(result.failure);
        if (result.failure === null) setAnnouncement(success);
        setPending(false);
    }

    function approve(event: React.FormEvent<HTMLFormElement>): void {
        event.preventDefault();
        if (pending) return;
        const form = new FormData(event.currentTarget);
        const read = readPlaytestingLimits(form);
        if ("invalid" in read) {
            setFailure({ message: `“${read.invalid}” is empty or out of range.` });
            return;
        }
        const inputKinds = form.getAll("inputKinds").filter((kind) => typeof kind === "string");
        if (inputKinds.length === 0) {
            setFailure({ message: "Choose at least one input the player may use." });
            return;
        }
        const body = new URLSearchParams({
            workspaceId,
            returnTo: workspacePath(workspaceId),
            expectedRevision: grant === null ? "" : String(grant.revision),
            allowRunningUrl: String(form.has("allowRunningUrl")),
            allowRegistryInstall: String(form.has("allowRegistryInstall")),
            evidenceRetentionDays: String(form.get("evidenceRetentionDays")),
            issueReporting: String(form.get("issueReporting"))
        });
        for (const [limit, value] of Object.entries(read.limits)) body.set(limit, String(value));
        for (const kind of inputKinds) body.append("inputKinds", kind);
        void mutate(workspacePlaytestingGrantPath(workspaceId), body, "The Playtesting grant is approved.");
    }

    function revoke(reason: string): void {
        if (pending || grant === null) return;
        const body = new URLSearchParams({
            workspaceId,
            returnTo: workspacePath(workspaceId),
            expectedRevision: String(grant.revision),
            grantId: grant.grantId,
            reason
        });
        void mutate(workspacePlaytestingGrantRevocationPath(workspaceId), body, "The Playtesting grant is revoked.");
    }

    const isActive = grant?.revokedAt === null;
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "aria-labelledby": "workspace-playtesting-grant-heading", "data-section": "workspace-playtesting-grant" },
        React.createElement("h3", { id: "workspace-playtesting-grant-heading", className: SECTION_HEADING_CLASS }, "Playtesting grant"),
        React.createElement(
            "p",
            { className: MUTED_BODY_CLASS },
            "One grant covers every playtest of this workspace. It caps what a playtest may spend and never permits a change to the repository."
        ),
        failure === null ? null : React.createElement(GrantFailureNotice, { failure }),
        announcement === "" ? null : React.createElement("p", { className: "text-sm text-success", role: "status" }, announcement),
        unavailable === undefined
            ? React.createElement(
                  React.Fragment,
                  null,
                  grant === null
                      ? React.createElement("p", { className: `${MUTED_META_CLASS} mt-3` }, "No grant has been approved, so no playtest can start.")
                      : React.createElement(GrantSummary, { grant }),
                  isActive
                      ? React.createElement(GrantRevocationForm, { pending, onRevoke: revoke })
                      : React.createElement(GrantApprovalForm, { previous: grant, workspaceEnabled, pending, onSubmit: approve })
              )
            : React.createElement(GrantUnavailableNotice, { unavailable })
    );
}
