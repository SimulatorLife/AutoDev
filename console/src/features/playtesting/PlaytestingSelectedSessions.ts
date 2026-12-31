"use client";

import type { PlaytestEpisode } from "@simulatorlife/autodev-core";
import React, { useRef } from "react";

import { Button } from "../../components/forms/Button.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MONO_META_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { executionSourceSummary } from "./playtesting-episode-presentation.ts";
import { playerLabel } from "./playtesting-labels.ts";

function sessionFacts(episode: PlaytestEpisode | undefined): React.JSX.Element {
    if (episode === undefined) {
        return React.createElement("p", { className: MUTED_META_CLASS }, "Player, build and date could not be read for this session.");
    }
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(
            "p",
            { className: "text-sm" },
            React.createElement(InstantDisplay, {
                value: episode.startedAt ?? episode.assignedAt,
                label: episode.startedAt === null ? "Assigned" : "Started"
            })
        ),
        React.createElement("p", { className: MUTED_META_CLASS }, `${playerLabel(episode.identity.player)} · ${executionSourceSummary(episode)}`)
    );
}

/**
The sessions chosen for review, each told apart by when it ran, who played it
and what it ran against, with its exact id.

Removing one takes its button off the page, so the keyboard moves to the list
itself rather than back to the top of the document.
*/
export function PlaytestingSelectedSessions({
    selectedEpisodeIds,
    episodes,
    disabled,
    onSelectionChange
}: {
    readonly selectedEpisodeIds: readonly string[];
    /**
  The sessions whose record was read; one missing here is shown by id alone.
  */
    readonly episodes: readonly PlaytestEpisode[];
    readonly disabled: boolean;
    readonly onSelectionChange: (episodeIds: readonly string[]) => void;
}): React.JSX.Element {
    const region = useRef<HTMLDivElement>(null);
    const change = (episodeIds: readonly string[]): void => {
        onSelectionChange(episodeIds);
        region.current?.focus();
    };
    const items = selectedEpisodeIds.map((episodeId) => {
        const facts = sessionFacts(episodes.find((episode) => episode.episodeId === episodeId));
        return React.createElement(
            "li",
            {
                key: episodeId,
                className: "flex min-w-0 items-start justify-between gap-3 rounded-lg border border-border p-3",
                "data-selected-session": episodeId
            },
            React.createElement(
                "div",
                { className: "min-w-0 wrap-anywhere" },
                facts,
                React.createElement("p", { className: MONO_META_CLASS }, episodeId)
            ),
            React.createElement(
                Button,
                {
                    variant: "quiet",
                    size: "compact",
                    disabled,
                    ariaLabel: `Remove session ${episodeId} from the review`,
                    onClick: () => change(selectedEpisodeIds.filter((id) => id !== episodeId))
                },
                "Remove"
            )
        );
    });
    const content =
        items.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "Choose a session above to prepare a review.")
            : React.createElement(
                  React.Fragment,
                  null,
                  React.createElement(
                      "ul",
                      { className: "grid min-w-0 gap-2 lg:grid-cols-2", "aria-label": "Sessions selected for analyst review" },
                      ...items
                  ),
                  React.createElement(
                      Button,
                      { variant: "secondary", size: "compact", className: "w-fit", disabled, onClick: () => change([]) },
                      "Clear selection"
                  )
              );
    return React.createElement(
        "div",
        { ref: region, tabIndex: -1, role: "group", "aria-label": "Selected sessions", className: "flex min-w-0 flex-col gap-2" },
        content
    );
}
