/**
What a reproduction episode replayed and showed, as Runtime recorded it: the
source episode, the symptom it looked for, whether it ran on the source's
snapshot, and whether the symptom appeared again. A reproduction under
changed conditions is shown as not comparable, never as a pass or a fail.

An episode that is not itself a reproduction offers to reproduce one of the
symptoms its record shows, once Runtime's launch capabilities are read; a reproduction that showed its symptom again offers
to create the finding it supports.
*/
import { type PlaytestEpisode, playtestEpisodeSymptoms, type PlaytestReproduction } from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { playtestReproductionSymptomLabel } from "./playtesting-labels.ts";
import { playtestingEpisodeHref, type PlaytestingScope } from "./playtesting-url.ts";
import { PlaytestingCreateFindingAction, PlaytestingReproduceAction } from "./PlaytestingReproduceActions.ts";
import type { PlaytestingRunSetup } from "./PlaytestingRunControls.ts";

const OUTCOME_LABELS: Readonly<Record<PlaytestReproduction["outcome"], string>> = {
    reproduced: "Reproduced: the same symptom appeared on the same snapshot",
    "not-reproduced": "Not reproduced: the replay ran on the same snapshot and the symptom did not appear",
    "not-comparable": "Not comparable: the replay did not run on the source's snapshot"
};

function sourceLink(scope: PlaytestingScope, episodeId: string): React.JSX.Element {
    return React.createElement("a", { className: ACTION_LINK_CLASS, href: playtestingEpisodeHref(scope, episodeId) }, `episode ${episodeId}`);
}

/**
The offer to reproduce a symptom of an episode that is not a reproduction.
A running URL attests no build, so it is never offered, and an episode whose
record shows no symptom has nothing to reproduce.
*/
function reproduceOffer(
    episode: PlaytestEpisode,
    scope: PlaytestingScope,
    workspaceId: string,
    setup: PlaytestingRunSetup
): React.JSX.Element | null {
    const launchSourceKind = episode.launchSource.kind;
    const symptoms = playtestEpisodeSymptoms(episode);
    if (launchSourceKind === "url" || symptoms.length === 0) return null;
    return React.createElement(
        "section",
        { className: LIST_PANEL_CLASS, "aria-labelledby": "playtest-reproduce-heading", "data-testid": "reproduce" },
        React.createElement("h2", { id: "playtest-reproduce-heading", className: SECTION_HEADING_CLASS }, "Reproduce"),
        setup.kind === "unavailable"
            ? React.createElement("p", { className: MUTED_META_CLASS }, `A reproduction cannot start: ${setup.message}`)
            : React.createElement(PlaytestingReproduceAction, {
                  capabilities: setup.capabilities,
                  scope,
                  workspaceId,
                  batchId: episode.batchId,
                  episodeId: episode.episodeId,
                  launchSourceKind,
                  persona: episode.persona,
                  symptoms
              })
    );
}

export function PlaytestingReproduction({
    episode,
    scope,
    workspaceId,
    setup
}: {
    readonly episode: PlaytestEpisode;
    readonly scope: PlaytestingScope;
    readonly workspaceId: string;
    readonly setup: PlaytestingRunSetup;
}): React.JSX.Element | null {
    const record = episode.reproduction;
    if (record === null) return reproduceOffer(episode, scope, workspaceId, setup);
    return React.createElement(
        "section",
        {
            className: LIST_PANEL_CLASS,
            "aria-labelledby": "playtest-reproduction-heading",
            "data-testid": "reproduction",
            "data-reproduction-outcome": record.outcome
        },
        React.createElement("h2", { id: "playtest-reproduction-heading", className: SECTION_HEADING_CLASS }, "Reproduction"),
        React.createElement("p", { className: "text-sm text-fg" }, OUTCOME_LABELS[record.outcome]),
        React.createElement("p", { className: "text-sm text-fg-secondary" }, playtestReproductionSymptomLabel(record.symptom)),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "Replayed ",
            String(record.replayedCalls),
            " calls of ",
            sourceLink(scope, record.source.episodeId),
            `; Runtime admitted ${String(record.admittedCalls)} of them again.`
        ),
        record.outcome === "reproduced"
            ? React.createElement(PlaytestingCreateFindingAction, { scope, workspaceId, episodeId: episode.episodeId })
            : null
    );
}
