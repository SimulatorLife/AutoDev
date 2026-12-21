"use client";

/**
Coordinates the run start acknowledgement with the one live status owner.

The dashboard owns one workspace-scoped status reader. The start form only
submits a typed request; the run-status panel is the sole status surface.
A terminal transition refreshes the server-rendered evidence and recent result.
*/
import type { ControlApiPlaytestingRunRecord, ControlApiPlaytestingRunStartedOperationOutput } from "@simulatorlife/autodev-core";
import { useRouter } from "next/navigation";
import React, { useCallback, useEffect, useState } from "react";

import { Icon } from "../../components/icons/Icon.ts";
import { cancellationAvailability, isTerminal, usePlaytestingActiveRuns } from "./active-runs/index.ts";
import type { PlaytestingScope } from "./playtesting-url.ts";
import { PlaytestingLaunchDialog, type PlaytestingLaunchDialogProperties } from "./PlaytestingLaunchDialog.tsx";
import { PlaytestingLiveRuns } from "./PlaytestingLiveRuns.ts";
import type { PlaytestingRunSetup } from "./PlaytestingRunControls.tsx";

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
