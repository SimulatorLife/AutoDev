"use client";

/**
The launch form: what to play, who plays it, what to look at, and how much it
may spend. It offers only what Runtime says this operator may launch now, and
Runtime checks the request again before anything starts.
*/
import {
    type ControlApiPlaytestingCapabilitiesOperationOutput,
    type ControlApiPlaytestingLaunchReadiness,
    PLAYTEST_DEFAULT_PERSONA,
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    PLAYTEST_LAUNCH_SOURCE_KINDS,
    PLAYTEST_PERSONAS,
    type PlaytestLaunchRequest,
    type PlaytestLaunchSource,
    type PlaytestLaunchSourceKind,
    playtestLaunchUrlOrigin,
    type PlaytestPersona,
    type WorkspacePlaytestingLimits
} from "@simulatorlife/autodev-core";
import React, { useState } from "react";

import { Button } from "../../components/forms/Button.ts";
import { Icon, type IconName } from "../../components/icons/Icon.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS, SECTION_LABEL_CLASS } from "../../components/ui/text-classes.ts";
import { workspacePath } from "../../lib/routes.ts";
import { PlaytestingLimitFields, readPlaytestingLimits } from "../workspaces/PlaytestingLimitFields.ts";
import { launchSourceKindLabel, personaDescription, personaLabel } from "./playtesting-labels.ts";

type PlaytestingCapabilities = ControlApiPlaytestingCapabilitiesOperationOutput;

/**
What an operator chose, before the launch is given the request id that makes
sending it twice start it once.
*/
export type PlaytestLaunchRequestDraft = Omit<PlaytestLaunchRequest, "requestId">;

const FIELD_LABEL_CLASS = `${SECTION_LABEL_CLASS} font-semibold`;
const MAX_FOCUS_LENGTH = 2000;

const FOCUS_PRESETS = [
    {
        id: "explore",
        icon: "search",
        title: "Explore the game",
        description: "Identify visible actions and how the current screen responds.",
        prompt: "Explore the game's visible controls and identify how a player can progress. Report only state changes observed on screen; do not assume hidden goals."
    },
    {
        id: "loop",
        icon: "repeat",
        title: "Follow one play loop",
        description: "Use visible actions to progress through one bounded, normal interaction loop.",
        prompt: "Follow the visible player interaction loop for one bounded cycle. Use only on-screen affordances and stop when the game shows a terminal result or a clear next-step boundary."
    },
    {
        id: "recovery",
        icon: "compass",
        title: "Check a recovery path",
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
The canonical form of what the operator typed, or null when Runtime would not
open it.
*/
function canonicalGameUrl(text: string): string | null {
    let href: string;
    try {
        href = new URL(text.trim()).href;
    } catch {
        return null;
    }
    return playtestLaunchUrlOrigin(href) === null ? null : href;
}

/**
The first source that can be used now, in the product's own order; the
default source when none can.
*/
function initialSourceKind(capabilities: PlaytestingCapabilities): PlaytestLaunchSourceKind {
    return PLAYTEST_LAUNCH_SOURCE_KINDS.find((kind) => capabilities.launchSources[kind].status === "ready") ?? PLAYTEST_LAUNCH_SOURCE_KINDS[0];
}

function ReadinessReasons({ readiness }: { readonly readiness: ControlApiPlaytestingLaunchReadiness }): React.JSX.Element {
    const reasons = readiness.reasons.map((reason) =>
        React.createElement(
            "li",
            { key: reason.code, "data-reason": reason.code },
            React.createElement("span", { className: "font-medium" }, reason.label),
            ": ",
            reason.message
        )
    );
    return React.createElement("ul", { className: "mt-2 grid gap-1 text-sm text-fg-secondary" }, ...reasons);
}

/**
Why nothing can be started, or nothing at all when something can. Capabilities
that could not be read are null, and `failure` says why.
*/
export function PlaytestingLaunchReadinessNotice({
    capabilities,
    failure,
    workspaceId
}: {
    readonly capabilities: PlaytestingCapabilities | null;
    readonly failure: string | null;
    readonly workspaceId: string | null;
}): React.JSX.Element | null {
    if (capabilities?.readiness.status === "ready") return null;
    return React.createElement(
        "section",
        {
            className: "rounded-lg border border-warning/40 bg-surface-raised p-4",
            "aria-label": "Why a playtest cannot start",
            "data-testid": "playtesting-launch-readiness"
        },
        React.createElement("p", { className: "font-semibold" }, "A playtest cannot start yet"),
        capabilities === null
            ? React.createElement("p", { className: "mt-2 text-sm text-fg-secondary" }, failure)
            : React.createElement(ReadinessReasons, { readiness: capabilities.readiness }),
        workspaceId === null
            ? null
            : React.createElement(
                  NavigationLink,
                  { href: workspacePath(workspaceId), className: `mt-3 inline-flex text-sm font-medium ${ACTION_LINK_CLASS}` },
                  "Open the workspace's Playtesting grant"
              )
    );
}

function RadioChoice({
    name,
    value,
    label,
    description,
    isSelected,
    disabled,
    onSelect
}: {
    readonly name: string;
    readonly value: string;
    readonly label: string;
    readonly description: string;
    readonly isSelected: boolean;
    readonly disabled: boolean;
    readonly onSelect: () => void;
}): React.JSX.Element {
    const chrome = isSelected ? "border-accent bg-accent/10 ring-1 ring-accent" : "border-border bg-surface";
    return React.createElement(
        "label",
        { className: `flex items-start gap-2 rounded-lg border p-3 ${chrome} ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"}` },
        React.createElement("input", {
            type: "radio",
            className: "mt-1 accent-accent",
            name,
            value,
            checked: isSelected,
            disabled,
            onChange: onSelect
        }),
        React.createElement(
            "span",
            { className: "min-w-0" },
            React.createElement("span", { className: "block text-sm font-medium text-fg" }, label),
            React.createElement("span", { className: `block ${MUTED_META_CLASS}` }, description)
        )
    );
}

const SOURCE_DESCRIPTIONS: Readonly<Record<PlaytestLaunchSourceKind, string>> = {
    commit: "Build and play the workspace's current commit.",
    "working-tree": "Build and play the files as they are now, uncommitted changes included.",
    url: "Play a game that is already served. The player stays on this address's origin."
};

function SourceFieldset({
    capabilities,
    selected,
    url,
    disabled,
    onSelect,
    onUrlChange
}: {
    readonly capabilities: PlaytestingCapabilities;
    readonly selected: PlaytestLaunchSourceKind;
    readonly url: string;
    readonly disabled: boolean;
    readonly onSelect: (kind: PlaytestLaunchSourceKind) => void;
    readonly onUrlChange: (url: string) => void;
}): React.JSX.Element {
    const choices = PLAYTEST_LAUNCH_SOURCE_KINDS.map((kind) => {
        const readiness = capabilities.launchSources[kind];
        const isReady = readiness.status === "ready";
        return React.createElement(RadioChoice, {
            key: kind,
            name: "launchSource",
            value: kind,
            label: launchSourceKindLabel(kind),
            description: isReady ? SOURCE_DESCRIPTIONS[kind] : (readiness.reasons[0]?.message ?? "Not available."),
            isSelected: selected === kind,
            disabled: disabled || !isReady,
            onSelect: () => onSelect(kind)
        });
    });
    const isUrlRefused = url.trim().length > 0 && canonicalGameUrl(url) === null;
    return React.createElement(
        "fieldset",
        { className: "grid gap-2", "data-testid": "playtesting-launch-source" },
        React.createElement("legend", { className: `mb-1 ${FIELD_LABEL_CLASS}` }, "What to play"),
        ...choices,
        selected === "url"
            ? React.createElement(
                  "label",
                  { className: `flex flex-col gap-1 ${MUTED_META_CLASS}` },
                  "Game URL",
                  React.createElement("input", {
                      type: "url",
                      name: "gameUrl",
                      className: TEXT_CONTROL_CLASS,
                      value: url,
                      placeholder: "http://localhost:5173/",
                      maxLength: 2048,
                      disabled,
                      autoComplete: "off",
                      "aria-invalid": isUrlRefused,
                      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onUrlChange(event.currentTarget.value)
                  }),
                  React.createElement(
                      "span",
                      isUrlRefused ? { className: "text-error", role: "alert" } : null,
                      "HTTPS, or HTTP on this machine. No credentials, query or fragment."
                  )
              )
            : null
    );
}

function PersonaFieldset({
    source,
    selected,
    disabled,
    onSelect
}: {
    readonly source: PlaytestLaunchSourceKind;
    readonly selected: PlaytestPersona;
    readonly disabled: boolean;
    readonly onSelect: (persona: PlaytestPersona) => void;
}): React.JSX.Element {
    const choices = PLAYTEST_PERSONAS.map((persona) => {
        const isReadmeMissing = persona === "readme-informed-player" && source === "url";
        return React.createElement(RadioChoice, {
            key: persona,
            name: "persona",
            value: persona,
            label: personaLabel(persona),
            description: isReadmeMissing ? "Needs the game's README, which a URL does not have." : personaDescription(persona),
            isSelected: selected === persona,
            disabled: disabled || isReadmeMissing,
            onSelect: () => onSelect(persona)
        });
    });
    return React.createElement(
        "fieldset",
        { className: "grid gap-2 sm:grid-cols-3", "data-testid": "playtesting-launch-persona" },
        React.createElement("legend", { className: `mb-1 ${FIELD_LABEL_CLASS}` }, "Who plays"),
        ...choices
    );
}

function FocusPreset({
    preset,
    isSelected,
    disabled,
    onSelect
}: {
    readonly preset: (typeof FOCUS_PRESETS)[number];
    readonly isSelected: boolean;
    readonly disabled: boolean;
    readonly onSelect: () => void;
}): React.JSX.Element {
    const chrome = isSelected ? "border-accent bg-accent/10 ring-1 ring-accent" : "border-border bg-surface hover:bg-surface-raised";
    return React.createElement(
        "button",
        {
            type: "button",
            onClick: onSelect,
            disabled,
            "aria-pressed": isSelected,
            className: `flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition ${chrome}`
        },
        React.createElement(
            "span",
            { className: "flex items-center gap-1.5 text-sm font-medium text-fg" },
            React.createElement(Icon, { name: preset.icon, size: 16 }),
            preset.title
        ),
        React.createElement("span", { className: MUTED_META_CLASS }, preset.description)
    );
}

function FocusField({
    focus,
    disabled,
    onChange
}: {
    readonly focus: string;
    readonly disabled: boolean;
    readonly onChange: (focus: string) => void;
}): React.JSX.Element {
    const presets = FOCUS_PRESETS.map((preset) =>
        React.createElement(FocusPreset, {
            key: preset.id,
            preset,
            isSelected: focus === preset.prompt,
            disabled,
            onSelect: () => onChange(preset.prompt)
        })
    );
    return React.createElement(
        "div",
        { className: "grid gap-2" },
        React.createElement("label", { htmlFor: "playtesting-focus", className: FIELD_LABEL_CLASS }, "What to focus on (optional)"),
        React.createElement("div", { className: "grid gap-2 sm:grid-cols-3" }, ...presets),
        React.createElement("textarea", {
            id: "playtesting-focus",
            name: "areasOfFocus",
            rows: 2,
            value: focus,
            maxLength: MAX_FOCUS_LENGTH,
            disabled,
            className: `${TEXT_CONTROL_CLASS} w-full py-2 leading-relaxed`,
            onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => onChange(event.target.value)
        })
    );
}

function BudgetsDisclosure({ limits, disabled }: { readonly limits: WorkspacePlaytestingLimits; readonly disabled: boolean }): React.JSX.Element {
    return React.createElement(
        "details",
        { className: "rounded-lg border border-border p-3", "data-testid": "playtesting-launch-budgets" },
        React.createElement("summary", { className: "cursor-pointer text-sm font-medium" }, "Budgets"),
        React.createElement(
            "p",
            { className: `my-2 ${MUTED_META_CLASS}` },
            "One episode to start with, and the grant's own limits for it. The grant is the most you can ask for."
        ),
        React.createElement(PlaytestingLimitFields, { limits: { ...limits, episodeCount: 1 }, maximum: limits, disabled })
    );
}

/**
The way to start, kept on screen: the form is longer than a phone's.
*/
function LaunchBar({ canSubmit, isStarting }: { readonly canSubmit: boolean; readonly isStarting: boolean }): React.JSX.Element {
    const button = React.createElement(
        Button,
        {
            type: "submit",
            variant: "primary",
            disabled: !canSubmit,
            busy: isStarting,
            className: "inline-flex min-h-12 w-full items-center justify-center gap-2 text-base font-semibold",
            dataAttributes: { "data-playtesting-launch-submit": "true" }
        },
        React.createElement(Icon, { name: "rocket", size: 18 }),
        isStarting ? "Starting…" : "Start playtest"
    );
    return React.createElement("div", { className: "sticky bottom-0 border-t border-border bg-surface py-3" }, button);
}

export function PlaytestingLaunchForm({
    capabilities,
    workspaceId,
    isLocked,
    isStarting,
    onLaunch,
    children
}: {
    readonly capabilities: PlaytestingCapabilities;
    readonly workspaceId: string;
    /**
  Whether an earlier launch still has to be settled before another may start.
  */
    readonly isLocked: boolean;
    readonly isStarting: boolean;
    readonly onLaunch: (draft: PlaytestLaunchRequestDraft) => void;
    readonly children?: React.ReactNode;
}): React.JSX.Element {
    const [sourceKind, setSourceKind] = useState<PlaytestLaunchSourceKind>(() => initialSourceKind(capabilities));
    const [url, setUrl] = useState("");
    const [persona, setPersona] = useState<PlaytestPersona>(PLAYTEST_DEFAULT_PERSONA);
    const [focus, setFocus] = useState("");
    const [invalid, setInvalid] = useState<string | null>(null);

    const { grant } = capabilities;
    const gameUrl = canonicalGameUrl(url);
    const canSubmit =
        !isLocked &&
        grant !== null &&
        capabilities.readiness.status === "ready" &&
        capabilities.launchSources[sourceKind].status === "ready" &&
        (sourceKind !== "url" || (gameUrl !== null && persona !== "readme-informed-player"));

    function launch(event: React.FormEvent<HTMLFormElement>): void {
        event.preventDefault();
        if (!canSubmit || grant === null) return;
        const read = readPlaytestingLimits(new FormData(event.currentTarget), grant.limits);
        if ("invalid" in read) {
            setInvalid(`“${read.invalid}” is empty or above what the grant allows.`);
            return;
        }
        setInvalid(null);
        const launchSource: PlaytestLaunchSource = sourceKind === "url" ? { kind: "url", url: gameUrl ?? "" } : { kind: sourceKind };
        onLaunch({
            schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
            workspaceId,
            capabilityRevision: capabilities.capabilityRevision,
            launchSource,
            persona,
            areasOfFocus: focus.trim() || null,
            limits: read.limits,
            reproduction: null
        });
    }

    return React.createElement(
        "form",
        { className: "grid gap-5", "aria-label": "New playtest", "data-testid": "playtesting-launch-form", onSubmit: launch, noValidate: true },
        React.createElement(SourceFieldset, {
            capabilities,
            selected: sourceKind,
            url,
            disabled: isLocked,
            onSelect: setSourceKind,
            onUrlChange: setUrl
        }),
        React.createElement(PersonaFieldset, { source: sourceKind, selected: persona, disabled: isLocked, onSelect: setPersona }),
        React.createElement(FocusField, { focus, disabled: isLocked, onChange: setFocus }),
        // A new grant brings new limits, and the fields hold their own values.
        grant === null
            ? null
            : React.createElement(BudgetsDisclosure, { key: `${grant.grantId}:${String(grant.revision)}`, limits: grant.limits, disabled: isLocked }),
        invalid === null ? null : React.createElement("p", { className: "text-sm text-error", role: "alert" }, invalid),
        children,
        React.createElement(LaunchBar, { canSubmit, isStarting })
    );
}
