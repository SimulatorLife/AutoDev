"use client";

import {
    assertWorkspaceVisualPlaytestTargetApproval,
    CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID,
    type ControlApiWorkspaceVisualPlaytestTargetsResponse,
    isRecord,
    playtestVisualProgressPolicy,
    type WorkspaceVisualPlaytestTargetApproval
} from "@simulatorlife/autodev-core";
import React, { useEffect, useState } from "react";

import { Button } from "../../components/forms/Button.ts";
import { CheckboxField } from "../../components/forms/CheckboxField.ts";
import { SELECT_CONTROL_BLOCK_WRAPPER_CLASS, SelectChevron } from "../../components/forms/SelectChevron.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS, NESTED_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { StatusBadge } from "../../components/status/StatusBadge.ts";
import { SELECT_CONTROL_CLASS, TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { MONO_META_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { workspacePath, workspaceVisualPlaytestTargetRevocationPath, workspaceVisualPlaytestTargetsPath } from "../../lib/routes.ts";
import { responseMessage } from "../playtesting/playtesting-run-messages.ts";

export interface WorkspaceVisualTargetUnavailable {
    readonly code: string;
    readonly message: string;
}

export type ConsoleWorkspaceVisualPlaytestTargetApproval = Omit<WorkspaceVisualPlaytestTargetApproval, "progressPolicy"> & {
    readonly progressPolicy?: WorkspaceVisualPlaytestTargetApproval["progressPolicy"] | undefined;
};

const DEFAULT_LIMITS = {
    episodeCount: 1,
    maxStepsPerEpisode: 80,
    wallTimeMs: 120_000,
    smartRequestsPerEpisode: 30,
    smartTokensPerEpisode: 25_000,
    screenshotCountPerEpisode: 160,
    artifactBytesPerEpisode: 64 * 1024 * 1024
} as const;

function workspaceTargetsFromResponse(value: unknown, workspaceId: string): ControlApiWorkspaceVisualPlaytestTargetsResponse | null {
    if (
        !isRecord(value) ||
        value.schema !== CONTROL_API_WORKSPACE_VISUAL_PLAYTEST_TARGETS_SCHEMA_ID ||
        value.workspaceId !== workspaceId ||
        typeof value.workspaceEnabled !== "boolean" ||
        !Array.isArray(value.targets)
    ) {
        return null;
    }
    for (const target of value.targets) {
        try {
            assertWorkspaceVisualPlaytestTargetApproval(target);
        } catch {
            return null;
        }
        if (target.workspaceId !== workspaceId) return null;
    }
    return value as unknown as ControlApiWorkspaceVisualPlaytestTargetsResponse;
}

function targetsFromMutationResponse(payload: unknown, workspaceId: string): ControlApiWorkspaceVisualPlaytestTargetsResponse | null {
    if (!isRecord(payload)) return null;
    if (payload.kind === "ok") {
        return workspaceTargetsFromResponse(payload.data, workspaceId);
    }
    if (isRecord(payload.currentTargets)) {
        return workspaceTargetsFromResponse(payload.currentTargets, workspaceId);
    }
    return null;
}

/**
The no-progress thresholds in force for a target, as the operator reads them.

The numbers are the effective ones — the approval's own — so the reader
sees what the Runtime will measure against rather than what was typed into
a form. A target that carries no thresholds is never cut short for not
advancing, and the reader is told that rather than shown a number that
would never be reached.
*/
function noProgressLimitLabel(target: ConsoleWorkspaceVisualPlaytestTargetApproval): string {
    const { progressPolicy, ...approval } = target;
    const effective = playtestVisualProgressPolicy(progressPolicy === undefined ? approval : { ...approval, progressPolicy });
    if (effective === null) {
        return "Not set: the run ends on its own budgets";
    }
    return `${effective.maxUnchangedDecisions} decisions · ${Math.round(effective.maxUnchangedMs / 1000)}s`;
}

function targetIdFromName(name: string): string {
    const normalized = name
        .normalize("NFKD")
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/gu, "-")
        .replaceAll(/^-+|-+$/gu, "")
        .slice(0, 96);
    return normalized || "visual-target";
}

function textField(
    label: string,
    name: string,
    options: {
        readonly defaultValue?: string;
        readonly required?: boolean;
        readonly placeholder?: string;
        readonly type?: "text" | "url" | "number";
        readonly min?: number;
        readonly max?: number;
        readonly className?: string;
    } = {}
): React.JSX.Element {
    return React.createElement(
        "label",
        {
            className: `flex min-w-0 flex-col gap-1 ${MUTED_META_CLASS} ${options.className ?? ""}`,
            key: name
        },
        label,
        React.createElement("input", {
            className: TEXT_CONTROL_CLASS,
            defaultValue: options.defaultValue,
            name,
            required: options.required ?? false,
            placeholder: options.placeholder,
            type: options.type ?? "text",
            min: options.min,
            max: options.max,
            maxLength: options.type === "number" ? undefined : 2048,
            autoComplete: "off"
        })
    );
}

function TargetCardHeading({
    target,
    isActive
}: {
    readonly target: ConsoleWorkspaceVisualPlaytestTargetApproval;
    readonly isActive: boolean;
}): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "flex flex-wrap items-start justify-between gap-3" },
        React.createElement(
            "div",
            { className: "min-w-0 flex-1" },
            React.createElement("p", { className: "font-medium" }, target.name),
            React.createElement("p", { className: `mt-1 break-all ${MONO_META_CLASS}` }, target.targetId),
            React.createElement("p", { className: `mt-2 break-all ${MUTED_BODY_CLASS}` }, target.entryUrl)
        ),
        React.createElement(StatusBadge, {
            status: isActive ? "ready" : "unavailable",
            label: isActive ? "Approved" : "Revoked"
        })
    );
}

function TargetRevocationFields({
    target,
    pendingTargetId
}: {
    readonly target: ConsoleWorkspaceVisualPlaytestTargetApproval;
    readonly pendingTargetId: string | null;
}): React.JSX.Element {
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(
            "label",
            { className: `flex min-w-64 flex-1 flex-col gap-1 ${MUTED_META_CLASS}` },
            "Reason",
            React.createElement("input", {
                className: TEXT_CONTROL_CLASS,
                name: "reason",
                maxLength: 1024,
                required: true,
                autoComplete: "off"
            })
        ),
        React.createElement(
            Button,
            {
                type: "submit",
                variant: "destructive",
                disabled: pendingTargetId !== null && pendingTargetId !== target.targetId,
                busy: pendingTargetId === target.targetId
            },
            pendingTargetId === target.targetId ? "Revoking…" : "Confirm revocation"
        )
    );
}

function TargetRevocationForm({
    target,
    pendingTargetId,
    onRevoke
}: {
    readonly target: ConsoleWorkspaceVisualPlaytestTargetApproval;
    readonly pendingTargetId: string | null;
    readonly onRevoke: (target: ConsoleWorkspaceVisualPlaytestTargetApproval, reason: string) => void;
}): React.JSX.Element {
    return React.createElement(
        "form",
        {
            className: "mt-3 flex flex-wrap items-end gap-3",
            onSubmit: (event: React.FormEvent<HTMLFormElement>) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                const reason = String(form.get("reason") ?? "").trim();
                if (reason.length > 0) onRevoke(target, reason);
            }
        },
        React.createElement(TargetRevocationFields, { target, pendingTargetId })
    );
}

function TargetRevocationControl({
    target,
    pendingTargetId,
    onRevoke
}: {
    readonly target: ConsoleWorkspaceVisualPlaytestTargetApproval;
    readonly pendingTargetId: string | null;
    readonly onRevoke: (target: ConsoleWorkspaceVisualPlaytestTargetApproval, reason: string) => void;
}): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "sm:col-span-2" },
        React.createElement(
            "details",
            {
                className: "rounded-md border border-error/60 p-3",
                "data-visual-target-revoke": target.targetId
            },
            React.createElement("summary", { className: "cursor-pointer text-sm font-medium text-error" }, "Revoke target"),
            React.createElement(TargetRevocationForm, { target, pendingTargetId, onRevoke })
        )
    );
}

function TargetApprovalStatus({
    target,
    isActive,
    pendingTargetId,
    onRevoke
}: {
    readonly target: ConsoleWorkspaceVisualPlaytestTargetApproval;
    readonly isActive: boolean;
    readonly pendingTargetId: string | null;
    readonly onRevoke: (target: ConsoleWorkspaceVisualPlaytestTargetApproval, reason: string) => void;
}): React.JSX.Element {
    if (isActive) return React.createElement(TargetRevocationControl, { target, pendingTargetId, onRevoke });
    return React.createElement(
        "div",
        { className: "sm:col-span-2" },
        React.createElement("p", { className: MUTED_META_CLASS }, `Revoked ${target.revokedAt} by ${target.revokedBy}: ${target.revocationReason}`)
    );
}

function targetCard(
    target: ConsoleWorkspaceVisualPlaytestTargetApproval,
    onRevoke: (target: ConsoleWorkspaceVisualPlaytestTargetApproval, reason: string) => void,
    pendingTargetId: string | null
): React.JSX.Element {
    const isActive = target.revokedAt === null;
    const allowedOrigins = target.allowedOrigins.join(", ");
    const inputsAndTiming = `${target.inputCapabilities.join(", ")} · ${target.controlTimingClass}`;
    const budget =
        `${target.limits.episodeCount} episode · ${target.limits.maxStepsPerEpisode} steps · ` +
        `${Math.round(target.limits.wallTimeMs / 1000)}s · ${target.limits.screenshotCountPerEpisode} frames`;
    const noProgress = noProgressLimitLabel(target);
    return React.createElement(
        "li",
        {
            key: target.targetId,
            className: NESTED_PANEL_CLASS,
            "data-visual-target": target.targetId,
            "data-approval-state": isActive ? "active" : "revoked"
        },
        React.createElement(TargetCardHeading, { target, isActive }),
        React.createElement(
            DetailGrid,
            { columns: 2, className: "mt-3" },
            React.createElement(DetailValue, { label: "Allowed origins", valueClassName: `${MUTED_BODY_CLASS} break-all` }, allowedOrigins),
            React.createElement(DetailValue, { label: "Inputs / timing", valueClassName: MUTED_BODY_CLASS }, inputsAndTiming),
            React.createElement(DetailValue, { label: "Entry requirement", valueClassName: MUTED_BODY_CLASS }, target.entryRequirements),
            React.createElement(DetailValue, { label: "Budget", valueClassName: MUTED_BODY_CLASS }, budget),
            React.createElement(DetailValue, { label: "No-progress limit", valueClassName: MUTED_BODY_CLASS }, noProgress),
            React.createElement(
                DetailValue,
                {
                    label: "Approved",
                    valueClassName: MUTED_BODY_CLASS,
                    rowClassName: "sm:col-span-2"
                },
                `${target.approvedAt} by ${target.approvedBy}`
            ),
            React.createElement(TargetApprovalStatus, { target, isActive, pendingTargetId, onRevoke })
        )
    );
}

interface VisualTargetApprovalFormProperties {
    readonly workspaceId: string;
    readonly workspaceEnabled: boolean;
    readonly targets: readonly ConsoleWorkspaceVisualPlaytestTargetApproval[] | null;
    readonly name: string;
    readonly targetId: string;
    readonly currentTarget: ConsoleWorkspaceVisualPlaytestTargetApproval | null;
    readonly expectedRevision: string;
    readonly canApproveTarget: boolean;
    readonly pending: boolean;
    readonly failure: string | null;
    readonly announcement: string;
    readonly onNameChange: (name: string) => void;
    readonly onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}

function TargetApprovalIdentityFields({
    name,
    targetId,
    onNameChange
}: {
    readonly name: string;
    readonly targetId: string;
    readonly onNameChange: (name: string) => void;
}): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "grid gap-3 md:grid-cols-2" },
        React.createElement(
            "label",
            { className: `flex flex-col gap-1 ${MUTED_META_CLASS}` },
            "Target name",
            React.createElement("input", {
                className: TEXT_CONTROL_CLASS,
                required: true,
                maxLength: 160,
                name: "name",
                value: name,
                onChange: (event: React.ChangeEvent<HTMLInputElement>) => onNameChange(event.currentTarget.value),
                autoComplete: "off"
            }),
            React.createElement("span", { className: MUTED_META_CLASS }, `Target id: ${targetId}`)
        ),
        textField("Already-running game URL", "entryUrl", {
            required: true,
            placeholder: "https://game.example/"
        })
    );
}

function TargetTimingControl(): React.JSX.Element {
    const options = (["turn-based", "pausable", "continuous"] as const).map((value) => React.createElement("option", { key: value, value }, value));
    return React.createElement(
        "label",
        { className: `flex flex-col gap-1 ${MUTED_META_CLASS}` },
        "Control timing",
        React.createElement(
            "span",
            { className: SELECT_CONTROL_BLOCK_WRAPPER_CLASS },
            React.createElement(
                "select",
                { className: `${SELECT_CONTROL_CLASS} w-full`, name: "controlTimingClass", defaultValue: "turn-based" },
                ...options
            ),
            React.createElement(SelectChevron)
        )
    );
}

function TargetEntryRequirementControl(): React.JSX.Element {
    const options = (["none", "consent-or-age-screen", "local-account", "credentialed"] as const).map((value) =>
        React.createElement("option", { key: value, value }, value)
    );
    return React.createElement(
        "label",
        { className: `flex flex-col gap-1 ${MUTED_META_CLASS}` },
        "Entry requirement",
        React.createElement(
            "span",
            { className: SELECT_CONTROL_BLOCK_WRAPPER_CLASS },
            React.createElement(
                "select",
                { className: `${SELECT_CONTROL_CLASS} w-full`, name: "entryRequirements", defaultValue: "none" },
                ...options
            ),
            React.createElement(SelectChevron)
        )
    );
}

function TargetInputFields(): React.JSX.Element {
    const capabilities = (["keyboard", "pointer", "gamepad"] as const).map((value) => {
        const label = value === "pointer" ? "Mouse / pointer" : value === "keyboard" ? "Keyboard" : "Gamepad";
        return React.createElement(CheckboxField, {
            key: value,
            name: "inputCapabilities",
            value,
            defaultChecked: value !== "gamepad",
            label
        });
    });
    return React.createElement(
        "div",
        { className: "grid gap-3 md:grid-cols-3" },
        React.createElement(
            "fieldset",
            { className: "flex flex-col gap-2" },
            React.createElement("legend", { className: MUTED_META_CLASS }, "Allowed inputs"),
            ...capabilities
        ),
        React.createElement(TargetTimingControl),
        React.createElement(TargetEntryRequirementControl)
    );
}

function TargetBudgetFields(): React.JSX.Element {
    const budgetOptions = [
        ["Episode count", "episodeCount", DEFAULT_LIMITS.episodeCount, 1, 1000],
        ["Decision steps", "maxStepsPerEpisode", DEFAULT_LIMITS.maxStepsPerEpisode, 1, 10_000],
        ["Wall time (ms)", "wallTimeMs", DEFAULT_LIMITS.wallTimeMs, 1000, 3_600_000],
        ["Smart requests", "smartRequestsPerEpisode", DEFAULT_LIMITS.smartRequestsPerEpisode, 0, 1000],
        ["Smart tokens", "smartTokensPerEpisode", DEFAULT_LIMITS.smartTokensPerEpisode, 0, 1_000_000],
        ["Screenshot count", "screenshotCountPerEpisode", DEFAULT_LIMITS.screenshotCountPerEpisode, 1, 2000],
        ["Artifact bytes", "artifactBytesPerEpisode", DEFAULT_LIMITS.artifactBytesPerEpisode, 1024, 1_073_741_824]
    ] as const;
    const fields = budgetOptions.map(([label, field, value, min, max]) =>
        textField(label, field, {
            defaultValue: String(value),
            required: true,
            type: "number",
            min,
            max
        })
    );
    return React.createElement(
        "details",
        { className: "rounded-lg border border-border p-3" },
        React.createElement("summary", { className: `cursor-pointer ${MUTED_BODY_CLASS} font-medium` }, "Per-episode budgets"),
        React.createElement("div", { className: "mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3" }, ...fields)
    );
}

function TargetNoProgressFields(): React.JSX.Element {
    const decisionLimit = textField("Decisions without progress", "maxUnchangedDecisions", {
        type: "number",
        min: 1,
        max: 10_000
    });
    const timeLimit = textField("Milliseconds without progress", "maxUnchangedMs", {
        type: "number",
        min: 1,
        max: 3_600_000
    });
    return React.createElement(
        "details",
        { className: "rounded-lg border border-border p-3" },
        React.createElement("summary", { className: `cursor-pointer ${MUTED_BODY_CLASS} font-medium` }, "No-progress thresholds"),
        React.createElement(
            "p",
            { className: `${MUTED_META_CLASS} mt-2` },
            "How long the game may show the player nothing new before the episode ends and reports that the game did not advance. Leave both blank and the run is never cut short for not advancing: it ends on its own budgets, and the runtime still reports what it measured."
        ),
        React.createElement("div", { className: "mt-3 grid gap-3 sm:grid-cols-2" }, decisionLimit, timeLimit)
    );
}

function TargetApprovalFeedback({
    failure,
    announcement,
    currentTarget,
    workspaceEnabled
}: {
    readonly failure: string | null;
    readonly announcement: string;
    readonly currentTarget: ConsoleWorkspaceVisualPlaytestTargetApproval | null;
    readonly workspaceEnabled: boolean;
}): React.JSX.Element {
    return React.createElement(
        React.Fragment,
        null,
        failure ? React.createElement("p", { className: "text-sm text-error", role: "alert" }, failure) : null,
        announcement ? React.createElement("p", { className: "text-sm text-success", role: "status" }, announcement) : null,
        currentTarget?.revokedAt === null
            ? React.createElement(
                  "p",
                  { className: MUTED_META_CLASS, role: "status" },
                  "This target id is already active. Revoke it before approving a replacement, or choose another name."
              )
            : null,
        workspaceEnabled
            ? null
            : React.createElement(
                  "p",
                  { className: MUTED_META_CLASS, role: "status" },
                  "This workspace is disabled. Target approvals are read-only until it is re-enabled."
              )
    );
}

function VisualTargetApprovalForm({
    workspaceId,
    workspaceEnabled,
    targets,
    name,
    targetId,
    currentTarget,
    expectedRevision,
    canApproveTarget,
    pending,
    failure,
    announcement,
    onNameChange,
    onSubmit
}: VisualTargetApprovalFormProperties): React.JSX.Element {
    const hiddenFields = [
        React.createElement("input", { key: "workspaceId", type: "hidden", name: "workspaceId", value: workspaceId }),
        React.createElement("input", { key: "returnTo", type: "hidden", name: "returnTo", value: workspacePath(workspaceId) }),
        React.createElement("input", { key: "expectedRevision", type: "hidden", name: "expectedRevision", value: expectedRevision }),
        React.createElement("input", { key: "targetId", type: "hidden", name: "targetId", value: targetId })
    ];
    const submitDisabled = pending || targets === null || !workspaceEnabled || !canApproveTarget || targetId === "visual-target";
    const submitLabel = pending ? "Approving visual target…" : "Approve visual target";
    return React.createElement(
        "form",
        {
            className: "grid gap-4 border-t border-border p-4",
            onSubmit,
            "aria-label": "Approve visual browser target",
            "data-visual-target-approval-form": workspaceId
        },
        ...hiddenFields,
        React.createElement(TargetApprovalIdentityFields, { name, targetId, onNameChange }),
        textField("Additional exact browser origins (comma-separated)", "additionalOrigins", {
            placeholder: "https://assets.example"
        }),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "The entry origin is added automatically. Remote origins must use HTTPS; HTTP is accepted only for loopback. Query strings, fragments, credentials, wildcards, and cross-origin navigation are refused."
        ),
        React.createElement(TargetInputFields),
        React.createElement(TargetBudgetFields),
        React.createElement(TargetNoProgressFields),
        React.createElement(TargetApprovalFeedback, { failure, announcement, currentTarget, workspaceEnabled }),
        React.createElement(
            Button,
            {
                className: "min-h-11 justify-self-start",
                disabled: submitDisabled,
                type: "submit",
                variant: "primary"
            },
            submitLabel
        )
    );
}

function VisualTargetApprovalDetails(properties: VisualTargetApprovalFormProperties): React.JSX.Element {
    return React.createElement(
        "details",
        {
            className: "mt-4 rounded-lg border border-border bg-surface",
            open: properties.targets?.length === 0
        },
        React.createElement("summary", { className: `cursor-pointer px-4 py-3 ${MUTED_BODY_CLASS} font-medium` }, "Add a visual target"),
        React.createElement(VisualTargetApprovalForm, properties)
    );
}

export function WorkspaceVisualPlaytestTargetManager({
    workspaceId,
    workspaceEnabled,
    initialTargets,
    unavailable
}: {
    readonly workspaceId: string;
    readonly workspaceEnabled: boolean;
    readonly initialTargets: readonly ConsoleWorkspaceVisualPlaytestTargetApproval[] | null;
    readonly unavailable?: WorkspaceVisualTargetUnavailable | undefined;
}): React.JSX.Element {
    const [targets, setTargets] = useState(initialTargets);
    const [pending, setPending] = useState(false);
    const [pendingTargetId, setPendingTargetId] = useState<string | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const [announcement, setAnnouncement] = useState("");
    const [name, setName] = useState("");
    const targetId = targetIdFromName(name);
    const currentTarget = targets?.find((target) => target.targetId === targetId) ?? null;
    const canApproveTarget = currentTarget === null || currentTarget.revokedAt !== null;
    const expectedRevision = currentTarget === null ? "" : String(currentTarget.revision);

    useEffect(() => setTargets(initialTargets), [initialTargets]);

    async function submitVisualTargetMutation(options: {
        readonly url: string;
        readonly body: URLSearchParams;
        readonly invalidMessage: string;
        readonly unreachableMessage: string;
        readonly onSuccess: (saved: { readonly targets: readonly ConsoleWorkspaceVisualPlaytestTargetApproval[] }) => void;
    }): Promise<void> {
        try {
            const response = await fetch(options.url, {
                method: "POST",
                headers: {
                    accept: "application/json",
                    "content-type": "application/x-www-form-urlencoded"
                },
                body: options.body
            });
            let payload: unknown;
            try {
                payload = await response.json();
            } catch {
                payload = null;
            }
            if (!response.ok) {
                const current = targetsFromMutationResponse(payload, workspaceId);
                if (current) setTargets(current.targets);
                setFailure(responseMessage(payload));
                return;
            }
            const saved = targetsFromMutationResponse(payload, workspaceId);
            if (!saved) {
                setFailure(options.invalidMessage);
                return;
            }
            options.onSuccess(saved);
        } catch {
            setFailure(options.unreachableMessage);
        }
    }

    async function submitTarget(event: React.FormEvent<HTMLFormElement>): Promise<void> {
        event.preventDefault();
        if (!workspaceEnabled || targets === null || !canApproveTarget) return;
        setFailure(null);
        setAnnouncement("");
        const form = new FormData(event.currentTarget);
        if (form.getAll("inputCapabilities").length === 0) {
            setFailure("Select at least one approved input capability.");
            return;
        }
        setPending(true);
        const body = new URLSearchParams();
        for (const [key, value] of form) {
            if (typeof value === "string") body.append(key, value);
        }
        try {
            await submitVisualTargetMutation({
                url: workspaceVisualPlaytestTargetsPath(workspaceId),
                body,
                invalidMessage: "Runtime returned an incompatible visual target approval response.",
                unreachableMessage: "The same-origin visual target request could not reach Runtime.",
                onSuccess: (saved) => {
                    setTargets(saved.targets);
                    setAnnouncement(
                        `Visual target ${targetId} approval was saved. Runtime still checks driver availability and target permissions before any play begins.`
                    );
                    setName("");
                }
            });
        } finally {
            setPending(false);
        }
    }

    async function revokeTarget(target: ConsoleWorkspaceVisualPlaytestTargetApproval, reason: string): Promise<void> {
        if (!workspaceEnabled || pendingTargetId !== null) return;
        setPendingTargetId(target.targetId);
        setFailure(null);
        setAnnouncement("");
        // The revocation route owns the target identity through its path. Repeating
        // it in the body would give the request two sources of truth for one
        // target, and the route rejects unknown body fields outright.
        const body = new URLSearchParams({
            workspaceId,
            approvalId: target.approvalId,
            expectedRevision: String(target.revision),
            reason,
            returnTo: workspacePath(workspaceId)
        });
        try {
            await submitVisualTargetMutation({
                url: workspaceVisualPlaytestTargetRevocationPath(workspaceId, target.targetId),
                body,
                invalidMessage: "Runtime returned an incompatible visual target revocation response.",
                unreachableMessage: "The same-origin visual target revocation could not reach Runtime.",
                onSuccess: (saved) => {
                    setTargets(saved.targets);
                    setAnnouncement(`Visual target ${target.targetId} was revoked.`);
                }
            });
        } finally {
            setPendingTargetId(null);
        }
    }

    return React.createElement(
        "section",
        {
            className: DETAIL_PANEL_CLASS,
            "aria-labelledby": "workspace-visual-targets-heading",
            "data-section": "workspace-visual-targets"
        },
        React.createElement(
            "h2",
            {
                id: "workspace-visual-targets-heading",
                className: SECTION_HEADING_CLASS
            },
            "Autonomous visual targets"
        ),
        React.createElement(
            "p",
            { className: MUTED_BODY_CLASS },
            "This approval is separate from the adapter checkout approval. It pins a browser entry URL, exact origins, permitted inputs, and per-episode budgets; it never grants shell or repository access and does not require re-approval for each game commit."
        ),
        React.createElement(
            "p",
            { className: `${MUTED_META_CLASS} mt-2` },
            "Approval records permission; it does not mean Play can run yet. Runtime preflight confirms the isolated browser driver and policy are ready before Play can start. P1 also refuses targets requiring consent/account setup or continuous timing. Local apps need an isolated browser profile and exact loopback origin."
        ),
        unavailable
            ? React.createElement(
                  "div",
                  {
                      className: "mt-3 rounded-lg border border-warning/40 bg-surface-raised p-4",
                      role: "status",
                      "data-visual-targets-unavailable": unavailable.code
                  },
                  React.createElement("p", { className: "font-medium" }, "Visual target approvals are unavailable"),
                  React.createElement("p", { className: `${MUTED_META_CLASS} mt-1` }, unavailable.message)
              )
            : targets === null
              ? React.createElement("p", { className: MUTED_META_CLASS }, "No visual target list was returned.")
              : targets.length === 0
                ? React.createElement(
                      "p",
                      { className: `${MUTED_META_CLASS} mt-3` },
                      "No visual browser targets have been approved for this workspace."
                  )
                : React.createElement(
                      "ul",
                      {
                          className: "mt-3 grid gap-3",
                          "aria-label": "Approved visual targets"
                      },
                      ...targets.map((target) => targetCard(target, (item, reason) => void revokeTarget(item, reason), pendingTargetId))
                  ),
        React.createElement(VisualTargetApprovalDetails, {
            workspaceId,
            workspaceEnabled,
            targets,
            name,
            targetId,
            currentTarget,
            expectedRevision,
            canApproveTarget,
            pending,
            failure,
            announcement,
            onNameChange: setName,
            onSubmit: submitTarget
        }),
        React.createElement(
            "p",
            { className: `${MUTED_META_CLASS} mt-3` },
            "An approval records authority only. The Play dialog still requires Runtime preflight to confirm the isolated browser driver and policy are ready before it can start."
        )
    );
}
