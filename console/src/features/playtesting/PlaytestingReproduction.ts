/**
What a reproduction episode replayed and showed, as Runtime recorded it: the
source episode, the symptom it looked for, whether it ran on the source's
snapshot, and whether the symptom appeared again. A reproduction under
changed conditions is shown as not comparable, never as a pass or a fail.
*/
import type { PlaytestEpisode, PlaytestReproduction, PlaytestReproductionSymptom } from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { playtestingEpisodeHref, type PlaytestingScope } from "./playtesting-url.ts";

const OUTCOME_LABELS: Readonly<Record<PlaytestReproduction["outcome"], string>> = {
    reproduced: "Reproduced: the same symptom appeared on the same snapshot",
    "not-reproduced": "Not reproduced: the replay ran on the same snapshot and the symptom did not appear",
    "not-comparable": "Not comparable: the replay did not run on the source's snapshot"
};

export function playtestReproductionSymptomLabel(symptom: PlaytestReproductionSymptom): string {
    switch (symptom.kind) {
        case "launch-failure": {
            return `Launch ended ${symptom.result}`;
        }
        case "failed-request": {
            return `${symptom.method} ${symptom.url} ${symptom.status === null ? "failed" : `answered ${String(symptom.status)}`}`;
        }
        case "page-error": {
            return `Uncaught page error: ${symptom.text}`;
        }
        default: {
            return `Console error: ${symptom.text}`;
        }
    }
}

function sourceLink(scope: PlaytestingScope, episodeId: string): React.JSX.Element {
    return React.createElement("a", { className: ACTION_LINK_CLASS, href: playtestingEpisodeHref(scope, episodeId) }, `episode ${episodeId}`);
}

export function PlaytestingReproduction({
    episode,
    scope
}: {
    readonly episode: PlaytestEpisode;
    readonly scope: PlaytestingScope;
}): React.JSX.Element | null {
    const record = episode.reproduction;
    if (record === null) return null;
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
        )
    );
}
