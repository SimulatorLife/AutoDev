"use client";

/**
Coordinates the run start acknowledgement with the one live status owner.

The dashboard owns one workspace-scoped status reader. The start form only
submits a typed request; the run-status panel is the sole status surface.
A terminal transition refreshes the server-rendered evidence and recent result.
*/
import {
    type ControlApiPlaytestingPolicyReadiness,
    type ControlApiPlaytestingRunRecord,
    type ControlApiPlaytestingRunStartedOperationOutput,
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    type PlaytestVisualPolicyId,
    type WorkspaceVisualPlaytestTargetApproval
} from "@simulatorlife/autodev-core";
import { useRouter } from "next/navigation";
import React, { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "../../components/forms/Button.ts";
import { SELECT_CONTROL_BLOCK_WRAPPER_CLASS, SelectChevron } from "../../components/forms/SelectChevron.ts";
import { Icon, type IconName } from "../../components/icons/Icon.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { SELECT_CONTROL_CLASS, TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS, MUTED_TEXT_CLASS, SECTION_LABEL_CLASS } from "../../components/ui/text-classes.ts";
import { workspacePath } from "../../lib/routes.ts";
import { cancellationAvailability, isTerminal, usePlaytestingActiveRuns } from "./active-runs/index.ts";
import { policyLabel } from "./playtesting-labels.ts";
import type { PlaytestingScope } from "./playtesting-url.ts";
import { PlaytestingLiveRuns } from "./PlaytestingLiveRuns.ts";
import { type PlaytestingRunSetup, type PlaytestLaunchRequestDraft, usePlaytestingLaunchRecovery } from "./PlaytestingRunControls.tsx";

function VisualReadinessReason({ reason }: { readonly reason: VisualModeReadiness["reasons"][number] }): React.JSX.Element {
    return React.createElement(
        "li",
        { key: reason.code },
        React.createElement("span", { className: "font-medium" }, reason.label),
        ": ",
        reason.message
    );
}

function unavailableVisualReadinessReason(): React.JSX.Element {
    return React.createElement(
        "li",
        null,
        "Runtime could not read visual mode readiness. This mode will not silently fall back to a headless policy."
    );
}

function VisualReadinessTarget({ targetReadiness }: { readonly targetReadiness: VisualModeReadiness["targets"][number] }): React.JSX.Element {
    const { target } = targetReadiness;
    const reasons = targetReadiness.reasons.map((reason) => reason.label).join(", ");
    const summary =
        target.name +
        " · " +
        target.targetId +
        " · revision " +
        String(target.revision) +
        " · approval " +
        target.approvalId +
        " · " +
        target.controlTimingClass +
        " · " +
        target.entryRequirements +
        " entry · " +
        (targetReadiness.eligibility === "supported" ? "eligible target" : "unsupported target") +
        (reasons.length > 0 ? ": " + reasons : "");
    return React.createElement("li", { key: target.targetId }, summary);
}

function VisualReadinessDetails({ readiness }: { readonly readiness: VisualModeReadiness | null }): React.JSX.Element {
    const reasonItems = (readiness?.reasons ?? []).map((reason) => React.createElement(VisualReadinessReason, { key: reason.code, reason }));
    const targetItems = readiness?.targets.map((targetReadiness) =>
        React.createElement(VisualReadinessTarget, { key: targetReadiness.target.targetId, targetReadiness })
    );
    return React.createElement(
        "details",
        { className: "mt-2", "data-testid": "visual-readiness-details" },
        React.createElement("summary", { className: `cursor-pointer ${MUTED_META_CLASS}` }, "Readiness and target details"),
        React.createElement(
            "ul",
            {
                className: "mt-2 grid gap-2 text-xs text-fg-secondary",
                "aria-label": "Autonomous visual readiness reasons"
            },
            ...reasonItems,
            readiness === null ? unavailableVisualReadinessReason() : null
        ),
        readiness && readiness.targets.length > 0
            ? React.createElement(
                  "ul",
                  {
                      className: "mt-3 grid gap-1 text-xs text-fg-muted",
                      "aria-label": "Approved visual targets"
                  },
                  ...(targetItems ?? [])
              )
            : null
    );
}

function visualModeReadinessCard(setup: PlaytestingRunSetup, workspaceId: string | null): React.JSX.Element {
    const readiness = setup.kind === "available" ? setup.capabilities.modeReadiness[AUTONOMOUS_VISUAL_MODE] : null;
    return React.createElement(
        "section",
        {
            className: "rounded-lg border border-border bg-background/50 p-4" + (readiness?.status === "ready" ? "" : " opacity-75"),
            "aria-label": "Autonomous visual mode readiness",
            "data-playtesting-mode": AUTONOMOUS_VISUAL_MODE,
            "data-mode-status": readiness?.status ?? "unavailable"
        },
        React.createElement("p", { className: "font-semibold" }, "Autonomous visual"),
        React.createElement(
            "p",
            { className: "mt-1 text-xs font-medium text-fg-muted" },
            readiness?.reasons[0]?.label ?? (readiness?.status === "ready" ? "Ready to run" : "Visual readiness unavailable")
        ),
        React.createElement(VisualReadinessDetails, { readiness }),
        workspaceId
            ? React.createElement(
                  NavigationLink,
                  {
                      href: workspacePath(workspaceId),
                      className: `mt-3 inline-flex text-sm font-medium ${ACTION_LINK_CLASS}`,
                      dataAttributes: {
                          "data-playtesting-manage-visual-targets": "true"
                      }
                  },
                  "Manage visual target permissions"
              )
            : null
    );
}

const TARGET_GRID_CLASS = "grid gap-1.5";
const FORM_LABEL_CLASS = `${SECTION_LABEL_CLASS} font-semibold`;

const AUTONOMOUS_VISUAL_MODE = "autonomous-visual";
type VisualModeReadiness = Extract<
    PlaytestingRunSetup,
    { readonly kind: "available" }
>["capabilities"]["modeReadiness"][typeof AUTONOMOUS_VISUAL_MODE];

const VISUAL_FOCUS_PRESETS = [
    {
        id: "explore",
        icon: "search",
        title: "Explore the Game",
        description: "Identify visible actions and how the current screen responds.",
        prompt: "Explore the game's visible controls and identify how a player can progress. Report only state changes observed on screen; do not assume hidden goals."
    },
    {
        id: "loop",
        icon: "repeat",
        title: "Follow One Play Loop",
        description: "Use visible actions to progress through one bounded, normal interaction loop.",
        prompt: "Follow the visible player interaction loop for one bounded cycle. Use only on-screen affordances and stop when the game shows a terminal result or a clear next-step boundary."
    },
    {
        id: "recovery",
        icon: "compass",
        title: "Check a Recovery Path",
        description: "Observe how one unclear or blocked action is communicated and whether a safe path forward exists.",
        prompt: "Explore one safe recovery path from an unclear or blocked screen. Record the visible reason and outcome without claiming a game result that was not shown."
    }
] as const satisfies readonly {
    readonly id: string;
    readonly icon: IconName;
    readonly title: string;
    readonly description: string;
    readonly prompt: string;
}[];

/**
Every reason the launch may not start, in one place.

The button's enabled state and the launch itself have to agree about this,
so the conditions are one function rather than two readings of the same
state.
*/
function canVisualLaunchStart({
    pending,
    recoveryReady,
    pendingLaunch,
    focus,
    workspaceId,
    hasTarget,
    modeReady,
    policyAvailable
}: {
    readonly pending: boolean;
    readonly recoveryReady: boolean;
    readonly pendingLaunch: unknown;
    readonly focus: string;
    readonly workspaceId: string | null;
    readonly hasTarget: boolean;
    readonly modeReady: boolean;
    readonly policyAvailable: boolean;
}): boolean {
    return (
        !pending &&
        recoveryReady &&
        pendingLaunch === null &&
        focus.trim().length <= 2000 &&
        Boolean(workspaceId) &&
        hasTarget &&
        modeReady &&
        policyAvailable
    );
}

/**
The launch request the cockpit sends, or null when there is nothing to
launch.

The budget in the request is the smaller of what the operator asked for and
what the approved target allows, so the request can never ask for more
than the target was approved for.
*/
function visualLaunchPayload({
    workspaceId,
    capabilityRevision,
    target,
    policyId,
    focus,
    episodes,
    steps
}: {
    readonly workspaceId: string | null;
    readonly capabilityRevision: string | null;
    readonly target: WorkspaceVisualPlaytestTargetApproval | null;
    readonly policyId: PlaytestVisualPolicyId;
    readonly focus: string;
    readonly episodes: number;
    readonly steps: number;
}): PlaytestLaunchRequestDraft | null {
    if (!workspaceId || !capabilityRevision || !target) {
        return null;
    }
    return {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        mode: AUTONOMOUS_VISUAL_MODE,
        workspaceId,
        capabilityRevision,
        targetId: target.targetId,
        policyId,
        areasOfFocus: focus.trim() || null,
        limits: {
            episodeCount: Math.min(episodes, target.limits.episodeCount),
            maxStepsPerEpisode: Math.min(steps, target.limits.maxStepsPerEpisode),
            wallTimeMs: target.limits.wallTimeMs,
            smartRequestsPerEpisode: target.limits.smartRequestsPerEpisode,
            smartTokensPerEpisode: target.limits.smartTokensPerEpisode,
            screenshotCountPerEpisode: target.limits.screenshotCountPerEpisode,
            artifactBytesPerEpisode: target.limits.artifactBytesPerEpisode
        }
    };
}

/**
The name the operator gave the area of focus, or what it is when they have
not named one.
*/
function visualFocusLabel(focus: string): string {
    const preset = VISUAL_FOCUS_PRESETS.find((candidate) => candidate.prompt === focus);
    if (preset !== undefined) return preset.title;
    return focus.trim().length > 0 ? "Custom focus" : "No focus";
}

/**
The decision backend the operator chose, if this mode offers it.
*/
function visualSelectedPolicy(
    policies: readonly ControlApiPlaytestingPolicyReadiness[],
    policyId: string
): ControlApiPlaytestingPolicyReadiness | undefined {
    return policies.find((policy) => policy.policyId === policyId);
}

type VisualTargetReadiness = VisualModeReadiness["targets"][number];
type VisualFocusPreset = (typeof VISUAL_FOCUS_PRESETS)[number];

function visualTargetOption(entry: VisualTargetReadiness): React.JSX.Element {
    const { target } = entry;
    return React.createElement(
        "option",
        { key: target.targetId, value: target.targetId },
        target.name + " (" + target.entryUrl + ") · " + target.targetId + " rev " + String(target.revision)
    );
}

function VisualTargetSelector({
    targets,
    selectedTargetId,
    disabled,
    onChange
}: {
    readonly targets: readonly VisualTargetReadiness[];
    readonly selectedTargetId: string;
    readonly disabled: boolean;
    readonly onChange: (targetId: string) => void;
}): React.JSX.Element {
    const options = targets.map(visualTargetOption);
    return React.createElement(
        "div",
        { className: TARGET_GRID_CLASS },
        React.createElement("label", { htmlFor: "visual-target-select", className: FORM_LABEL_CLASS }, "Target Selector"),
        React.createElement(
            "span",
            { className: SELECT_CONTROL_BLOCK_WRAPPER_CLASS },
            React.createElement(
                "select",
                {
                    id: "visual-target-select",
                    value: selectedTargetId,
                    disabled,
                    onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onChange(event.target.value),
                    className: `${SELECT_CONTROL_CLASS} w-full`,
                    "data-testid": "visual-target-select"
                },
                ...options
            ),
            React.createElement(SelectChevron)
        )
    );
}

function policyReadinessOption(policy: ControlApiPlaytestingPolicyReadiness): React.JSX.Element {
    const unavailableReason = policy.reasons[0]?.message ?? "not reachable";
    const label = policyLabel(policy.policyId) + (policy.status === "ready" ? "" : " · unavailable: " + unavailableReason);
    return React.createElement(
        "option",
        {
            key: policy.policyId,
            value: policy.policyId,
            disabled: policy.status !== "ready"
        },
        label
    );
}

function VisualPolicySelector({
    policies,
    selectedPolicyId,
    disabled,
    isPolicyAvailable,
    onChange
}: {
    readonly policies: readonly ControlApiPlaytestingPolicyReadiness[];
    readonly selectedPolicyId: PlaytestVisualPolicyId;
    readonly disabled: boolean;
    readonly isPolicyAvailable: boolean;
    readonly onChange: (policyId: PlaytestVisualPolicyId) => void;
}): React.JSX.Element {
    const options = policies.map(policyReadinessOption);
    const explanation = isPolicyAvailable
        ? "The backend that chooses each action. Its own readiness is reported above."
        : "The selected decision backend is not reachable, so no run can start with it.";
    return React.createElement(
        "div",
        { className: TARGET_GRID_CLASS },
        React.createElement("label", { htmlFor: "visual-policy-select", className: FORM_LABEL_CLASS }, "Decision backend"),
        React.createElement(
            "span",
            { className: SELECT_CONTROL_BLOCK_WRAPPER_CLASS },
            React.createElement(
                "select",
                {
                    id: "visual-policy-select",
                    value: selectedPolicyId,
                    disabled,
                    onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onChange(event.target.value as PlaytestVisualPolicyId),
                    className: `${SELECT_CONTROL_CLASS} w-full`,
                    "data-testid": "visual-policy-select"
                },
                ...options
            ),
            React.createElement(SelectChevron)
        ),
        React.createElement("p", { className: `text-xs ${MUTED_TEXT_CLASS}` }, explanation)
    );
}

function VisualTargetIdentity({ target }: { readonly target: WorkspaceVisualPlaytestTargetApproval }): React.JSX.Element {
    return React.createElement(
        "div",
        null,
        React.createElement("h4", { className: "font-semibold text-fg" }, target.name),
        React.createElement(
            "p",
            { className: `text-xs ${MUTED_TEXT_CLASS}`, "data-testid": "visual-target-identity" },
            `${target.targetId} · revision ${String(target.revision)} · approval ${target.approvalId}`
        )
    );
}

function VisualTargetHeading({ target }: { readonly target: WorkspaceVisualPlaytestTargetApproval }): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-2" },
        React.createElement(
            "div",
            { className: "flex items-center gap-2" },
            React.createElement("span", { className: "flex h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-accent/20" }),
            React.createElement(VisualTargetIdentity, { target })
        ),
        React.createElement("span", { className: "rounded-md bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent" }, "Ready · Ungated")
    );
}

function VisualTargetMetadataItem({
    icon,
    label,
    value,
    valueStyle = "text"
}: {
    readonly icon: IconName;
    readonly label: string;
    readonly value: string;
    readonly valueStyle?: "code" | "text";
}): React.JSX.Element {
    const valueClass = valueStyle === "code" ? "font-mono text-fg font-medium" : "font-medium text-fg";
    return React.createElement(
        "span",
        { className: "inline-flex items-center gap-1" },
        React.createElement(Icon, { name: icon, size: 12, className: MUTED_TEXT_CLASS }),
        label,
        React.createElement(valueStyle === "code" ? "code" : "span", { className: valueClass }, value)
    );
}

function VisualTargetMetadata({ target }: { readonly target: WorkspaceVisualPlaytestTargetApproval }): React.JSX.Element {
    const controls = (target.inputCapabilities ?? ["keyboard", "pointer"]).join(" + ");
    return React.createElement(
        "div",
        { className: "mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-muted" },
        React.createElement(VisualTargetMetadataItem, { icon: "globe", label: "", value: target.entryUrl, valueStyle: "code" }),
        React.createElement(VisualTargetMetadataItem, { icon: "gamepad", label: "Controls: ", value: controls }),
        React.createElement(VisualTargetMetadataItem, { icon: "clock", label: "Timing: ", value: target.controlTimingClass }),
        React.createElement("span", { "data-testid": "visual-target-build-identity" }, `Build identity: ${NOT_OBSERVED_LABEL} (URL-only target)`)
    );
}

function visualTargetBudgetEntries(target: WorkspaceVisualPlaytestTargetApproval): readonly (readonly [string, string])[] {
    const artifactBytes = target.limits.artifactBytesPerEpisode;
    const artifactStorage = Number.isSafeInteger(artifactBytes / 1_048_576)
        ? `${(artifactBytes / 1_048_576).toLocaleString("en-US")} MiB`
        : `${artifactBytes.toLocaleString("en-US")} bytes`;
    return [
        ["Wall time", `${target.limits.wallTimeMs.toLocaleString("en-US")} ms`],
        ["Smart requests", target.limits.smartRequestsPerEpisode.toLocaleString("en-US")],
        ["Smart tokens", target.limits.smartTokensPerEpisode.toLocaleString("en-US")],
        ["Screenshots", target.limits.screenshotCountPerEpisode.toLocaleString("en-US")],
        ["Artifact storage", artifactStorage]
    ];
}

function VisualTargetBudgetEntry({ label, value }: { readonly label: string; readonly value: string }): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "flex items-baseline justify-between gap-3" },
        React.createElement("dt", { className: MUTED_TEXT_CLASS }, label),
        React.createElement("dd", { className: "font-medium text-fg" }, value)
    );
}

function VisualTargetBudget({ target }: { readonly target: WorkspaceVisualPlaytestTargetApproval }): React.JSX.Element {
    const entries = visualTargetBudgetEntries(target).map(([label, value]) =>
        React.createElement(VisualTargetBudgetEntry, { key: label, label, value })
    );
    return React.createElement(
        "details",
        { className: "mt-3", "data-testid": "visual-approved-budget-details" },
        React.createElement("summary", { className: "cursor-pointer text-xs font-medium text-fg-muted" }, "Other approved per-episode limits"),
        React.createElement("dl", { className: "mt-2 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2" }, ...entries)
    );
}

function VisualApprovedTargetCard({ target }: { readonly target: WorkspaceVisualPlaytestTargetApproval }): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "rounded-xl border border-accent bg-surface p-4 shadow-sm", "data-testid": "visual-target-card" },
        React.createElement(VisualTargetHeading, { target }),
        React.createElement(VisualTargetMetadata, { target }),
        React.createElement(VisualTargetBudget, { target })
    );
}

function VisualTargetUnavailableCard({ workspaceId }: { readonly workspaceId: string | null }): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "rounded-xl border border-warning/40 bg-surface p-4" },
        React.createElement("p", { className: "text-sm font-medium text-fg" }, "No approved visual playtest target available"),
        React.createElement(
            "p",
            { className: "mt-1 text-xs text-fg-muted" },
            "An approved local browser target (e.g. http://localhost:5173/) is required to run the Autonomous Visual AI Player."
        ),
        workspaceId
            ? React.createElement(
                  NavigationLink,
                  {
                      href: workspacePath(workspaceId),
                      className: `mt-3 inline-flex text-xs font-semibold ${ACTION_LINK_CLASS}`
                  },
                  "Configure visual target in Workspaces →"
              )
            : null
    );
}

function VisualFocusPresetCard({
    preset,
    isSelected,
    disabled,
    onSelect
}: {
    readonly preset: VisualFocusPreset;
    readonly isSelected: boolean;
    readonly disabled: boolean;
    readonly onSelect: () => void;
}): React.JSX.Element {
    const className =
        "flex flex-col items-start gap-1 rounded-xl border p-3.5 text-left transition " +
        (isSelected
            ? "border-accent bg-accent/10 shadow-sm ring-1 ring-accent"
            : "border-border bg-surface hover:border-fg-muted/40 hover:bg-surface-raised");
    return React.createElement(
        "button",
        { type: "button", onClick: onSelect, disabled, className },
        React.createElement(
            "span",
            { className: "flex items-center gap-1.5 text-sm font-semibold text-fg" },
            React.createElement(Icon, { name: preset.icon, size: 16 }),
            preset.title
        ),
        React.createElement("span", { className: "text-xs text-fg-secondary leading-relaxed" }, preset.description)
    );
}

function VisualFocusPresetGrid({
    areasOfFocus,
    disabled,
    onChange
}: {
    readonly areasOfFocus: string;
    readonly disabled: boolean;
    readonly onChange: (focus: string) => void;
}): React.JSX.Element {
    const presetCards = VISUAL_FOCUS_PRESETS.map((preset) =>
        React.createElement(VisualFocusPresetCard, {
            key: preset.id,
            preset,
            isSelected: areasOfFocus === preset.prompt,
            disabled,
            onSelect: () => onChange(preset.prompt)
        })
    );
    return React.createElement(
        "div",
        { className: "grid gap-2" },
        React.createElement("label", { className: FORM_LABEL_CLASS }, "1. Focus Presets"),
        React.createElement("div", { className: "grid gap-2 sm:grid-cols-3" }, ...presetCards)
    );
}

function VisualEpisodeCountOption({
    count,
    isSelected,
    disabled,
    onSelect
}: {
    readonly count: number;
    readonly isSelected: boolean;
    readonly disabled: boolean;
    readonly onSelect: () => void;
}): React.JSX.Element {
    const className =
        "rounded-lg border px-4 py-2 text-xs font-medium transition " +
        (isSelected ? "border-accent bg-accent text-fg-inverse shadow-sm" : "border-border bg-surface text-fg hover:bg-surface-raised");
    return React.createElement(
        "button",
        { type: "button", onClick: onSelect, disabled, className },
        String(count) + (count === 1 ? " episode" : " episodes")
    );
}

function VisualEpisodeCountControls({
    maximum,
    options,
    selectedCount,
    disabled,
    onSelect
}: {
    readonly maximum: number;
    readonly options: readonly number[];
    readonly selectedCount: number;
    readonly disabled: boolean;
    readonly onSelect: (count: number) => void;
}): React.JSX.Element {
    const optionElements = options.map((count) =>
        React.createElement(VisualEpisodeCountOption, {
            key: count,
            count,
            isSelected: selectedCount === count,
            disabled,
            onSelect: () => onSelect(count)
        })
    );
    return React.createElement(
        "div",
        { className: TARGET_GRID_CLASS },
        React.createElement("label", { className: FORM_LABEL_CLASS }, `3. Episode Count (max ${String(maximum)})`),
        React.createElement("div", { className: "flex flex-wrap gap-2", "data-testid": "visual-episode-options" }, ...optionElements)
    );
}

function VisualStepCapOption({
    step,
    isSelected,
    disabled,
    onSelect
}: {
    readonly step: number;
    readonly isSelected: boolean;
    readonly disabled: boolean;
    readonly onSelect: () => void;
}): React.JSX.Element {
    const className =
        "rounded-lg border px-4 py-2 text-xs font-medium transition " +
        (isSelected ? "border-accent bg-accent text-fg-inverse shadow-sm" : "border-border bg-surface text-fg hover:bg-surface-raised");
    return React.createElement("button", { type: "button", onClick: onSelect, disabled, className }, String(step) + " steps");
}

function VisualStepCapControls({
    maximum,
    options,
    selectedCount,
    disabled,
    onSelect
}: {
    readonly maximum: number;
    readonly options: readonly number[];
    readonly selectedCount: number;
    readonly disabled: boolean;
    readonly onSelect: (step: number) => void;
}): React.JSX.Element {
    const optionElements = options.map((step) =>
        React.createElement(VisualStepCapOption, {
            key: step,
            step,
            isSelected: selectedCount === step,
            disabled,
            onSelect: () => onSelect(step)
        })
    );
    return React.createElement(
        "div",
        { className: TARGET_GRID_CLASS },
        React.createElement("label", { className: FORM_LABEL_CLASS }, `4. Step Cap (max ${String(maximum)})`),
        React.createElement("div", { className: "flex flex-wrap gap-2", "data-testid": "visual-step-options" }, ...optionElements)
    );
}

function VisualLaunchIntroduction(): React.JSX.Element {
    return React.createElement(
        "div",
        null,
        React.createElement("h3", { id: "visual-cockpit-heading", className: "text-base font-semibold text-fg" }, "Autonomous Visual AI Player"),
        React.createElement(
            "p",
            { className: "mt-1 text-sm text-fg-muted" },
            "Explores your approved browser game with vision and keyboard/pointer input."
        )
    );
}

function visualLaunchSummary(target: WorkspaceVisualPlaytestTargetApproval | null, episodes: number, steps: number, focusLabel: string): string {
    if (target === null) return "No approved visual target is available; configure one in Workspaces before starting.";
    return (
        target.name +
        " · " +
        String(episodes) +
        (episodes === 1 ? " episode" : " episodes") +
        " · " +
        String(steps) +
        " steps · approved budget: " +
        String(target.limits.smartTokensPerEpisode) +
        " tokens, " +
        String(target.limits.smartRequestsPerEpisode) +
        " decisions, " +
        String(Math.round(target.limits.wallTimeMs / 1000)) +
        "s · Focus: " +
        focusLabel
    );
}

function VisualLaunchSummary({ text }: { readonly text: string }): React.JSX.Element {
    return React.createElement("p", { className: "text-xs font-medium text-fg-muted", "data-testid": "visual-launch-summary" }, text);
}

function VisualLaunchAction({
    canSubmit,
    isLaunching,
    hasTarget,
    isReady,
    onLaunch
}: {
    readonly canSubmit: boolean;
    readonly isLaunching: boolean;
    readonly hasTarget: boolean;
    readonly isReady: boolean;
    readonly onLaunch: () => void;
}): React.JSX.Element {
    const targetLabel = hasTarget ? (isReady ? "Launch Visual Playtest" : "Visual Readiness Not Ready") : "No Target Selected";
    const label = isLaunching ? "Starting visual playtest…" : targetLabel;
    return React.createElement(
        Button,
        {
            type: "button",
            variant: "primary",
            disabled: !canSubmit && !isLaunching,
            busy: isLaunching,
            onClick: onLaunch,
            className: "inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl px-6 py-3.5 text-base font-semibold shadow-md",
            dataAttributes: { "data-playtesting-visual-submit": "true" }
        },
        React.createElement(Icon, { name: "rocket", size: 18 }),
        label
    );
}

function VisualPlaytestLaunchCockpit({
    setup,
    workspaceId,
    onRunStarted
}: {
    readonly setup: PlaytestingRunSetup;
    readonly workspaceId: string | null;
    readonly onRunStarted: (started: ControlApiPlaytestingRunStartedOperationOutput) => void;
}): React.JSX.Element {
    const launchRecovery = usePlaytestingLaunchRecovery({
        setup,
        workspaceId,
        onRunStarted
    });
    const readiness = setup.kind === "available" ? setup.capabilities.modeReadiness[AUTONOMOUS_VISUAL_MODE] : null;
    const isReady = readiness?.status === "ready";
    const supportedTargets = readiness?.targets.filter((t) => t.eligibility === "supported") ?? [];

    const [selectedTargetId, setSelectedTargetId] = useState<string>(supportedTargets[0]?.target.targetId ?? "");
    const primaryTarget = supportedTargets.find((t) => t.target.targetId === selectedTargetId)?.target ?? supportedTargets[0]?.target ?? null;

    const approvedMaxEpisodes = primaryTarget?.limits.episodeCount ?? 1;
    const approvedMaxSteps = primaryTarget?.limits.maxStepsPerEpisode ?? 50;

    const episodeOptions = Array.from(
        new Set([1, 2, 5, 10].filter((episodeCount) => episodeCount <= approvedMaxEpisodes).concat(approvedMaxEpisodes))
    ).sort((a, b) => a - b);

    const stepOptions = Array.from(new Set([10, 25, 50, 80, 100, 150].filter((s) => s <= approvedMaxSteps).concat(approvedMaxSteps))).sort(
        (a, b) => a - b
    );

    const [areasOfFocus, setAreasOfFocus] = useState<string>(VISUAL_FOCUS_PRESETS[0].prompt);
    const [selectedPolicyId, setSelectedPolicyId] = useState<PlaytestVisualPolicyId>("smart-direct");
    const [selectedEpisodes, setSelectedEpisodes] = useState<number>(1);
    const [selectedSteps, setSelectedSteps] = useState<number>(approvedMaxSteps);

    const effectiveEpisodes = Math.min(selectedEpisodes, approvedMaxEpisodes);
    const effectiveSteps = Math.min(selectedSteps, approvedMaxSteps);
    const focusLabel = visualFocusLabel(areasOfFocus);

    // The decision backends this mode offers, with each one's own readiness.
    // A backend that cannot be reached is offered but cannot be chosen.
    const policyOptions = readiness?.policies ?? [];
    const isSelectedPolicyAvailable = visualSelectedPolicy(policyOptions, selectedPolicyId)?.status === "ready";

    const isLaunching = Boolean(launchRecovery.pending || launchRecovery.pendingLaunch);
    const canSubmit = canVisualLaunchStart({
        pending: launchRecovery.pending,
        recoveryReady: launchRecovery.recoveryReady,
        pendingLaunch: launchRecovery.pendingLaunch,
        focus: areasOfFocus,
        workspaceId,
        hasTarget: primaryTarget !== null,
        modeReady: isReady,
        policyAvailable: isSelectedPolicyAvailable
    });

    const handleLaunch = (): void => {
        if (!canSubmit) return;
        const launchPayload = visualLaunchPayload({
            workspaceId,
            capabilityRevision: setup.kind === "available" ? setup.capabilities.capabilityRevision : null,
            target: primaryTarget,
            policyId: selectedPolicyId,
            focus: areasOfFocus,
            episodes: effectiveEpisodes,
            steps: effectiveSteps
        });
        if (launchPayload === null) return;
        void launchRecovery.startLaunch(launchPayload);
    };

    const summary = visualLaunchSummary(primaryTarget, effectiveEpisodes, effectiveSteps, focusLabel);
    return React.createElement(
        "section",
        {
            className: "grid gap-4 rounded-lg border border-border bg-surface-raised p-4 sm:p-5",
            "aria-labelledby": "visual-cockpit-heading",
            "data-testid": "playtesting-visual-launch"
        },
        React.createElement(VisualLaunchIntroduction),
        React.createElement(VisualLaunchSummary, { text: summary }),
        React.createElement(VisualLaunchAction, {
            canSubmit,
            isLaunching,
            hasTarget: primaryTarget !== null,
            isReady,
            onLaunch: handleLaunch
        }),
        supportedTargets.length > 1
            ? React.createElement(VisualTargetSelector, {
                  targets: supportedTargets,
                  selectedTargetId: primaryTarget?.targetId ?? "",
                  disabled: launchRecovery.pendingLaunch !== null,
                  onChange: setSelectedTargetId
              })
            : null,
        policyOptions.length > 0
            ? React.createElement(VisualPolicySelector, {
                  policies: policyOptions,
                  selectedPolicyId,
                  disabled: launchRecovery.pendingLaunch !== null,
                  isPolicyAvailable: isSelectedPolicyAvailable,
                  onChange: setSelectedPolicyId
              })
            : null,
        primaryTarget
            ? React.createElement(VisualApprovedTargetCard, { target: primaryTarget })
            : React.createElement(VisualTargetUnavailableCard, { workspaceId }),
        React.createElement(VisualFocusPresetGrid, {
            areasOfFocus,
            disabled: launchRecovery.pendingLaunch !== null,
            onChange: setAreasOfFocus
        }),
        React.createElement(
            "div",
            { className: TARGET_GRID_CLASS },
            React.createElement("label", { htmlFor: "visual-focus-textarea", className: FORM_LABEL_CLASS }, "2. Areas of Focus & Objectives"),
            React.createElement("textarea", {
                id: "visual-focus-textarea",
                rows: 2,
                value: areasOfFocus,
                onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => setAreasOfFocus(event.target.value),
                maxLength: 2000,
                disabled: launchRecovery.pendingLaunch !== null,
                placeholder: "e.g., Focus on vehicle cornering, recovery from wall hits, and finish line detection",
                className: `${TEXT_CONTROL_CLASS} w-full py-2 leading-relaxed`
            })
        ),
        React.createElement(VisualEpisodeCountControls, {
            maximum: approvedMaxEpisodes,
            options: episodeOptions,
            selectedCount: effectiveEpisodes,
            disabled: launchRecovery.pendingLaunch !== null,
            onSelect: setSelectedEpisodes
        }),
        React.createElement(VisualStepCapControls, {
            maximum: approvedMaxSteps,
            options: stepOptions,
            selectedCount: effectiveSteps,
            disabled: launchRecovery.pendingLaunch !== null,
            onSelect: setSelectedSteps
        }),
        launchRecovery.recoveryPanel,
        launchRecovery.statusMessage
    );
}

/**
Keeps the browser's own dialog open or closed with the page's state.

The dialog is the browser's: it traps focus and closes on Escape. The
page's state says whether it should be open and the browser's own state
says whether it is, and the two have to agree.
*/
function syncPlaytestDialog(dialog: HTMLDialogElement | null, isOpen: boolean): void {
    if (!dialog) return;
    if (isOpen && !dialog.open) {
        dialog.showModal();
        return;
    }
    if (!isOpen && dialog.open) dialog.close();
}

/**
What the live-run disclosure says while it is closed.

A disclosure that says "Live run status" when a run is active hides the
one thing the operator opened it for.
*/
function liveRunStatusLabel(activeCount: number, totalCount: number): string {
    if (activeCount > 0) {
        return `${String(activeCount)} active ${activeCount === 1 ? "run" : "runs"} · view live status`;
    }
    // The disclosure is about the runs in flight, not about the runs the
    // workspace has recorded: "No runs yet" would be false in a workspace with
    // a long history and no run in flight right now.
    return totalCount > 0 ? "Most recent run status" : "No live runs";
}

interface PlaytestingLaunchDialogProperties {
    readonly setup: PlaytestingRunSetup;
    readonly workspaceId: string | null;
    readonly isOpen: boolean;
    readonly onClose: () => void;
    readonly onRunStarted: (started: ControlApiPlaytestingRunStartedOperationOutput) => void;
}

function PlaytestingLaunchDialogHeader({ onClose }: { readonly onClose: () => void }): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "flex items-start justify-between gap-4 border-b border-border px-5 py-4 sm:px-6" },
        React.createElement(
            "div",
            null,
            React.createElement("h2", { id: "playtesting-new-dialog-title", className: "text-lg font-semibold tracking-tight" }, "New playtest"),
            React.createElement(
                "p",
                { className: "mt-1 text-sm text-fg-muted" },
                "An AI player opens the approved game in a browser and plays it from what the screen shows."
            )
        ),
        React.createElement(Button, { variant: "quiet", onClick: onClose, ariaLabel: "Close new playtest dialog" }, "Close")
    );
}

function PlaytestingLaunchDialog({ setup, workspaceId, isOpen, onClose, onRunStarted }: PlaytestingLaunchDialogProperties): React.JSX.Element {
    const dialogReference = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        syncPlaytestDialog(dialogReference.current, isOpen);
    }, [isOpen]);

    return React.createElement(
        "dialog",
        {
            ref: dialogReference,
            className:
                "m-auto max-h-[calc(100dvh-2rem)] w-[min(52rem,calc(100%-2rem))] overflow-y-auto rounded-xl border border-border bg-surface p-0 text-fg shadow-2xl backdrop:bg-scrim",
            "aria-labelledby": "playtesting-new-dialog-title",
            "data-testid": "playtesting-new-dialog",
            onClose
        },
        React.createElement(PlaytestingLaunchDialogHeader, { onClose }),
        React.createElement("div", { className: "border-b border-border px-5 py-4 sm:px-6" }, visualModeReadinessCard(setup, workspaceId)),
        React.createElement(
            "div",
            { className: "p-5 sm:p-6" },
            React.createElement(VisualPlaytestLaunchCockpit, { setup, workspaceId, onRunStarted })
        )
    );
}

function PlaytestingStartButton({ workspaceId, onOpen }: { readonly workspaceId: string | null; readonly onOpen: () => void }): React.JSX.Element {
    return React.createElement(
        "button",
        {
            type: "button",
            className:
                "inline-flex min-h-11 items-center gap-2 rounded-lg bg-accent px-5 py-2.5 text-sm font-semibold text-fg-inverse shadow-sm transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60",
            onClick: onOpen,
            disabled: workspaceId === null,
            "aria-label": "Start playtest",
            title: workspaceId === null ? "Choose a workspace before starting a playtest" : undefined,
            "data-playtesting-open-dialog": "true"
        },
        React.createElement(Icon, { name: "play", size: 16, className: "text-accent" }),
        "Start playtest"
    );
}

function PlaytestingStartControls({
    setup,
    workspaceId,
    isOpen,
    onOpen,
    onClose,
    onRunStarted
}: PlaytestingLaunchDialogProperties & {
    readonly onOpen: () => void;
}): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-end gap-3" },
        React.createElement(PlaytestingStartButton, { workspaceId, onOpen }),
        React.createElement(PlaytestingLaunchDialog, {
            setup,
            workspaceId,
            isOpen,
            onClose,
            onRunStarted
        })
    );
}

function PlaytestingRunStatusDisclosure({
    workspaceId,
    scope,
    focusedBatchId,
    activeCount,
    totalCount,
    allowCancel,
    cancelUnavailableReason,
    live
}: {
    readonly workspaceId: string;
    readonly scope: PlaytestingScope;
    readonly focusedBatchId: string | null;
    readonly activeCount: number;
    readonly totalCount: number;
    readonly allowCancel: boolean;
    readonly cancelUnavailableReason: string | null;
    readonly live: ReturnType<typeof usePlaytestingActiveRuns>;
}): React.JSX.Element {
    return React.createElement(
        "details",
        {
            className: "rounded-lg border border-border bg-surface/50",
            open: totalCount > 0,
            "data-testid": "playtesting-run-status-disclosure"
        },
        React.createElement(
            "summary",
            { className: "cursor-pointer list-none px-4 py-3 text-sm font-medium" },
            liveRunStatusLabel(activeCount, totalCount)
        ),
        React.createElement(
            "div",
            { className: "border-t border-border p-3" },
            React.createElement(PlaytestingLiveRuns, {
                workspaceId,
                scope,
                initialFocusedBatchId: focusedBatchId,
                showEmptyState: true,
                allowCancel,
                cancelUnavailableReason,
                live
            })
        )
    );
}

export function PlaytestingRunDashboard({
    setup,
    scope,
    showRunControls = true
}: {
    readonly setup: PlaytestingRunSetup;
    readonly scope: PlaytestingScope;
    readonly showRunControls?: boolean;
}): React.JSX.Element {
    const router = useRouter();
    const [playDialogOpen, setPlayDialogOpen] = useState(false);
    const live = usePlaytestingActiveRuns({
        workspaceId: scope.workspaceId ?? null
    });
    const [focusedBatchId, setFocusedBatchId] = useState(scope.liveBatchId);

    const onRunStarted = useCallback(
        (started: ControlApiPlaytestingRunStartedOperationOutput) => {
            const record: ControlApiPlaytestingRunRecord = {
                batchId: started.batchId,
                status: started.status,
                cancellationReason: null,
                result: null,
                error: null
            };
            setFocusedBatchId(started.batchId);
            setPlayDialogOpen(false);
            live.trackRun({
                batchId: started.batchId,
                assignmentCount: started.assignmentCount,
                createdAt: started.createdAt,
                sessions: started.sessions,
                record
            });
            const url = new URL(globalThis.location.href);
            url.searchParams.set("liveBatch", started.batchId);
            globalThis.history.pushState(null, "", url);
        },
        [live.trackRun]
    );
    const operatorActionsAvailable = setup.kind === "available" ? setup.capabilities.operatorActionsAvailable : null;
    const { allowed: canCancel, reason: cancelUnavailableReason } = cancellationAvailability(operatorActionsAvailable);
    const terminalBatches = live.state.runs
        .filter((run) => isTerminal(run.record))
        .map((run) => run.batchId)
        .join(",");
    useEffect(() => {
        if (terminalBatches) router.refresh();
    }, [router, terminalBatches]);

    const activeCount = live.state.runs.filter((run) => !isTerminal(run.record)).length;
    return React.createElement(
        React.Fragment,
        null,
        showRunControls
            ? React.createElement(PlaytestingStartControls, {
                  setup,
                  workspaceId: scope.workspaceId,
                  isOpen: playDialogOpen,
                  onOpen: () => setPlayDialogOpen(true),
                  onClose: () => setPlayDialogOpen(false),
                  onRunStarted
              })
            : null,
        scope.workspaceId && scope.view === "overview"
            ? React.createElement(PlaytestingRunStatusDisclosure, {
                  workspaceId: scope.workspaceId,
                  scope,
                  focusedBatchId,
                  activeCount,
                  totalCount: live.state.runs.length,
                  allowCancel: canCancel,
                  cancelUnavailableReason,
                  live
              })
            : null
    );
}
