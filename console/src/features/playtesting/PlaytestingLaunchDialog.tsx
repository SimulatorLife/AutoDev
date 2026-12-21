"use client";

/**
The Play dialog: the launch form, beside the recovery that settles a launch
whose answer was lost.
*/
import type { ControlApiPlaytestingCapabilitiesOperationOutput, ControlApiPlaytestingRunStartedOperationOutput } from "@simulatorlife/autodev-core";
import React, { useEffect, useRef } from "react";

import { Button } from "../../components/forms/Button.ts";
import { PlaytestingLaunchForm, PlaytestingLaunchReadinessNotice } from "./PlaytestingLaunchForm.ts";
import { type PlaytestingRunSetup, usePlaytestingLaunchRecovery } from "./PlaytestingRunControls.tsx";

function RecoverableLaunch({
    setup,
    capabilities,
    workspaceId,
    onRunStarted
}: {
    readonly setup: PlaytestingRunSetup;
    readonly capabilities: ControlApiPlaytestingCapabilitiesOperationOutput;
    readonly workspaceId: string;
    readonly onRunStarted: (started: ControlApiPlaytestingRunStartedOperationOutput) => void;
}): React.JSX.Element {
    const recovery = usePlaytestingLaunchRecovery({ setup, workspaceId, onRunStarted });
    return React.createElement(
        PlaytestingLaunchForm,
        {
            capabilities,
            workspaceId,
            isLocked: recovery.pending || !recovery.recoveryReady || recovery.pendingLaunch !== null,
            isStarting: recovery.pending,
            onLaunch: (draft) => void recovery.startLaunch(draft)
        },
        recovery.recoveryPanel,
        recovery.statusMessage
    );
}

function DialogTitle(): React.JSX.Element {
    return React.createElement(
        "div",
        null,
        React.createElement("h2", { id: "playtesting-new-dialog-title", className: "text-lg font-semibold tracking-tight" }, "New playtest"),
        React.createElement(
            "p",
            { className: "mt-1 text-sm text-fg-muted" },
            "An AI player opens the game in a browser and plays it from what the screen shows."
        )
    );
}

/**
Keeps the browser's own dialog open or closed with the page's state.

The dialog is the browser's: it traps focus and closes on Escape. The
page's state says whether it should be open and the browser's own state
says whether it is, and the two have to agree.
*/
function syncDialog(dialog: HTMLDialogElement | null, isOpen: boolean): void {
    if (!dialog) return;
    if (isOpen && !dialog.open) {
        dialog.showModal();
        return;
    }
    if (!isOpen && dialog.open) dialog.close();
}

export interface PlaytestingLaunchDialogProperties {
    readonly setup: PlaytestingRunSetup;
    readonly workspaceId: string | null;
    readonly isOpen: boolean;
    readonly onClose: () => void;
    readonly onRunStarted: (started: ControlApiPlaytestingRunStartedOperationOutput) => void;
}

export function PlaytestingLaunchDialog({ setup, workspaceId, isOpen, onClose, onRunStarted }: PlaytestingLaunchDialogProperties): React.JSX.Element {
    const dialogReference = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        syncDialog(dialogReference.current, isOpen);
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
        React.createElement(
            "div",
            { className: "flex items-start justify-between gap-4 border-b border-border px-5 py-4 sm:px-6" },
            React.createElement(DialogTitle),
            React.createElement(Button, { variant: "quiet", onClick: onClose, ariaLabel: "Close new playtest dialog" }, "Close")
        ),
        React.createElement(
            "div",
            { className: "grid gap-5 p-5 sm:p-6" },
            React.createElement(PlaytestingLaunchReadinessNotice, {
                capabilities: setup.kind === "available" ? setup.capabilities : null,
                failure: setup.kind === "available" ? null : setup.message,
                workspaceId
            }),
            workspaceId !== null && setup.kind === "available"
                ? React.createElement(RecoverableLaunch, { setup, capabilities: setup.capabilities, workspaceId, onRunStarted })
                : null
        )
    );
}
