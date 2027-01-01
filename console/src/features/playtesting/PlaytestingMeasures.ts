/**
The observational measures of a set of episodes (measurement contract §2),
as Core computes them: each with its numerator, denominator and units, the
episodes whose facts were not recorded, and the reason a measure that had no
opportunity is unobserved. The Console computes nothing of its own here; it
renders Core's numbers and the page signals Runtime recorded.
*/
import {
    computePlaytestObservationalMeasures,
    PLAYTEST_MEASURE_FAMILIES,
    type PlaytestEpisode,
    type PlaytestMeasureFamily,
    type PlaytestObservationalMeasure,
    type PlaytestObservationalMeasures,
    type PlaytestPageSignals
} from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MONO_META_CLASS, MUTED_META_CLASS, SECTION_LABEL_CLASS } from "../../components/ui/text-classes.ts";

const FAMILY_LABELS: Readonly<Record<PlaytestMeasureFamily, string>> = {
    launch: "Launch",
    stability: "Stability",
    interaction: "Interaction",
    progress: "Progress",
    expectation: "Expectation accuracy",
    "cost-and-time": "Cost and time"
};

const HOURS_DIGITS = 2;

function quantity(value: number, unit: string): string {
    return unit === "episode-hours" ? `${value.toFixed(HOURS_DIGITS)} episode-hours` : `${String(value)} ${unit}`;
}

/**
A measure as a reader checks it: the count over its denominator, never a
bare percentage that hides how few episodes it rests on.
*/
function measureValue(measure: PlaytestObservationalMeasure): string {
    if (measure.numerator === null || measure.denominator === null) return `${NOT_OBSERVED_LABEL}: ${measure.unobservedReason ?? ""}`.trim();
    return `${quantity(measure.numerator, measure.numeratorUnit)} over ${quantity(measure.denominator, measure.denominatorUnit)}`;
}

function measureRow(measure: PlaytestObservationalMeasure): React.JSX.Element {
    const missing = measure.missingEpisodes === 0 ? null : `${String(measure.missingEpisodes)} episodes not recorded`;
    return React.createElement(
        "tr",
        { key: measure.measureId, "data-measure": measure.measureId, "data-measure-status": measure.status },
        React.createElement("th", { scope: "row", className: "px-2 py-1 text-left align-top font-normal text-fg" }, measure.label),
        React.createElement("td", { className: "px-2 py-1 align-top text-fg-secondary" }, measureValue(measure)),
        React.createElement("td", { className: `px-2 py-1 align-top ${MUTED_META_CLASS}` }, missing)
    );
}

function familyTable(family: PlaytestMeasureFamily, measures: readonly PlaytestObservationalMeasure[]): React.JSX.Element | null {
    const rows = measures.filter((measure) => measure.family === family);
    if (rows.length === 0) return null;
    return React.createElement(
        "table",
        { key: family, className: "w-full text-sm", "data-measure-family": family },
        React.createElement("caption", { className: `${SECTION_LABEL_CLASS} text-left` }, FAMILY_LABELS[family]),
        React.createElement("tbody", null, ...rows.map((measure) => measureRow(measure)))
    );
}

function signalSamples(label: string, samples: readonly { readonly at: string; readonly text: string }[]): React.JSX.Element | null {
    if (samples.length === 0) return null;
    return React.createElement(
        "div",
        { key: label, className: "space-y-1" },
        React.createElement("p", { className: SECTION_LABEL_CLASS }, label),
        React.createElement(
            "ul",
            { className: "space-y-1", "aria-label": label },
            ...samples.map((sample, index) =>
                React.createElement(
                    "li",
                    { key: `${label}:${String(index)}`, className: MONO_META_CLASS },
                    React.createElement(InstantDisplay, { value: sample.at, label: "Reported" }),
                    ` ${sample.text}`
                )
            )
        )
    );
}

/**
What the page itself reported, word for word, for one episode.
*/
function pageSignalSamples(signals: PlaytestPageSignals | null): React.JSX.Element | null {
    if (signals === null) return null;
    const samples = [
        signalSamples("Uncaught page errors", signals.pageErrors.samples),
        signalSamples("Console errors", signals.consoleErrors.samples),
        signalSamples(
            "Failed requests",
            signals.failedRequests.samples.map((entry) => ({
                at: entry.at,
                text: `${entry.method} ${entry.url} ${entry.status === null ? "failed" : String(entry.status)}`
            }))
        )
    ].filter((element) => element !== null);
    if (samples.length === 0) return null;
    return React.createElement("div", { className: "space-y-3", "data-page-signals": "" }, ...samples);
}

/**
The tables of a measures record, one per family that has a measure.
*/
export function playtestingMeasureTables(measures: PlaytestObservationalMeasures["measures"]): readonly React.JSX.Element[] {
    return PLAYTEST_MEASURE_FAMILIES.map((family) => familyTable(family, measures)).filter((element) => element !== null);
}

export function PlaytestingMeasures({ episodes }: { readonly episodes: readonly PlaytestEpisode[] }): React.JSX.Element {
    const { measures } = computePlaytestObservationalMeasures(episodes);
    const single = episodes.length === 1 ? episodes[0] : undefined;
    return React.createElement(
        "section",
        { className: LIST_PANEL_CLASS, "aria-labelledby": "playtest-measures-heading", "data-testid": "observational-measures" },
        React.createElement("h2", { id: "playtest-measures-heading", className: SECTION_HEADING_CLASS }, "Measures"),
        ...playtestingMeasureTables(measures),
        single === undefined ? null : pageSignalSamples(single.pageSignals)
    );
}
