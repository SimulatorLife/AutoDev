/**
The Compare view: one build comparison, as Runtime decided it.

A comparison is a claim about two builds under one frozen benchmark, so the
view shows what the claim rests on before what it concludes: the builds and
the experiment's hypothesis, whether the launch conditions matched and every
reason they did not, how many frozen pairs were observed, then each measure
with its rates on both builds, its interval and its verdict. The decision and
its reason come from Runtime; the view never totals measures into an overall
verdict. An owner's disposition, when one is recorded, is shown as recorded;
the Console does not deploy anything.
*/

import type { PlaytestCohortRates, PlaytestComparison, PlaytestComparisonMeasureResult } from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL, StatusBadge, type StatusBadgeVariant } from "../../components/status/StatusBadge.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS } from "../../components/ui/text-classes.ts";
import { playtestingComparisonHref, type PlaytestingScope } from "./playtesting-url.ts";

const SECTION_STACK_CLASS = "flex flex-col gap-2";
const TABLE_CELL_CLASS = "px-2 py-1 text-left align-top font-mono text-sm";

const MODE_LABELS: Readonly<Record<PlaytestComparison["mode"], string>> = {
    "matched-conditions": "Matched conditions",
    observational: "Observational",
    "not-comparable": "Not comparable"
};

const DECISION_LABELS: Readonly<Record<PlaytestComparison["decision"], string>> = {
    "eligible-for-owner-promotion": "Eligible for owner promotion",
    "hold-regression": "Hold: regression",
    "hold-inconclusive": "Hold: inconclusive",
    "hold-not-comparable": "Hold: not comparable"
};

const VERDICT_LABELS: Readonly<Record<PlaytestComparisonMeasureResult["verdict"], string>> = {
    improved: "Improved",
    regressed: "Regressed",
    "no-material-change": "No material change",
    inconclusive: "Inconclusive",
    passes: "Passes",
    breaches: "Breaches",
    uncertain: "Uncertain",
    "not-comparable": "Not comparable"
};

function decisionVariant(decision: PlaytestComparison["decision"]): StatusBadgeVariant {
    if (decision === "eligible-for-owner-promotion") return "valid";
    if (decision === "hold-regression") return "error";
    return "pending";
}

function verdictVariant(verdict: PlaytestComparisonMeasureResult["verdict"]): StatusBadgeVariant {
    if (verdict === "improved" || verdict === "passes") return "valid";
    if (verdict === "regressed" || verdict === "breaches") return "error";
    if (verdict === "no-material-change") return "configured";
    return "pending";
}

function share(value: number | null): string {
    return value === null ? NOT_OBSERVED_LABEL : `${(value * 100).toFixed(1)}%`;
}

function ratesLabel(rates: PlaytestCohortRates): string {
    return `${share(rates.raw)} raw · ${share(rates.fixedWeight)} fixed-weight · ${String(rates.observedEpisodes)} episodes`;
}

function intervalLabel(measure: PlaytestComparisonMeasureResult): string {
    if (measure.interval === null) return NOT_OBSERVED_LABEL;
    const { lower, upper, confidenceLevel } = measure.interval;
    return `[${lower.toFixed(3)}, ${upper.toFixed(3)}] at ${String(Math.round(confidenceLevel * 100))}%`;
}

function shortBuild(build: string): string {
    return build.slice(0, 12);
}

function verdictBadge(verdict: PlaytestComparisonMeasureResult["verdict"]): React.JSX.Element {
    return React.createElement(StatusBadge, { status: verdictVariant(verdict), label: VERDICT_LABELS[verdict] });
}

function decisionBadge(decision: PlaytestComparison["decision"]): React.JSX.Element {
    return React.createElement(StatusBadge, { status: decisionVariant(decision), label: DECISION_LABELS[decision] });
}

const MEASURE_COLUMNS = ["Measure", "Direction", "Reference build", "Candidate build", "Pairs", "Interval of the benefit", "Verdict"] as const;

function measuresHead(): React.JSX.Element {
    const header = (label: string) => React.createElement("th", { key: label, scope: "col", className: TABLE_CELL_CLASS }, label);
    return React.createElement("thead", null, React.createElement("tr", null, MEASURE_COLUMNS.map(header)));
}

function measureRow(measure: PlaytestComparisonMeasureResult): React.JSX.Element {
    const cell = (content: React.ReactNode) => React.createElement("td", { className: TABLE_CELL_CLASS }, content);
    return React.createElement(
        "tr",
        { key: measure.measureId, "data-comparison-measure": measure.measureId },
        cell(`${measure.measureId} (${measure.role === "primary" ? "primary" : "guardrail"})`),
        cell(`${measure.direction === "higher-is-better" ? "Higher" : "Lower"} is better · margin ${String(measure.margin)}`),
        cell(ratesLabel(measure.reference)),
        cell(ratesLabel(measure.candidate)),
        cell(`${String(measure.pairs)} of ${String(measure.expectedPairs)}`),
        cell(intervalLabel(measure)),
        cell(verdictBadge(measure.verdict))
    );
}

function measuresTable(comparison: PlaytestComparison): React.JSX.Element {
    const table = React.createElement(
        "table",
        { className: "min-w-full", "aria-label": "Measures" },
        measuresHead(),
        React.createElement("tbody", null, comparison.measures.map(measureRow))
    );
    return React.createElement("div", { className: "overflow-x-auto" }, table);
}

function reasonsSection(comparison: PlaytestComparison): React.JSX.Element | null {
    if (comparison.reasons.length === 0) return null;
    return React.createElement(
        "div",
        { className: SECTION_STACK_CLASS, "data-comparison-reasons": String(comparison.reasons.length) },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Why the conditions differ"),
        React.createElement(
            "ul",
            { className: "list-disc pl-5" },
            comparison.reasons.map((reason) => React.createElement("li", { key: reason, className: MUTED_BODY_CLASS }, reason))
        )
    );
}

function dispositionLabel(comparison: PlaytestComparison): string {
    const record = comparison.disposition;
    if (record === null) return "No disposition recorded";
    return `${record.disposition === "promote" ? "Promote" : "Hold"} by ${record.decidedBy}: ${record.reason}`;
}

function comparisonLink(scope: PlaytestingScope, entry: PlaytestComparison): React.JSX.Element {
    const link = React.createElement(
        NavigationLink,
        { href: playtestingComparisonHref(scope, entry.comparisonId), className: ACTION_LINK_CLASS },
        `${entry.experimentId}: ${DECISION_LABELS[entry.decision]}`
    );
    return React.createElement("li", { key: entry.comparisonId }, link);
}

function otherComparisons(scope: PlaytestingScope, others: readonly PlaytestComparison[], total: number): React.JSX.Element | null {
    if (others.length === 0) return null;
    const links = others.map((entry) => comparisonLink(scope, entry));
    return React.createElement(
        "nav",
        { "aria-label": "Other comparisons", className: SECTION_STACK_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, `Other comparisons (${String(total)} in all)`),
        React.createElement("ul", { className: SECTION_STACK_CLASS }, links)
    );
}

function coverageLabel(comparison: PlaytestComparison): string {
    const { pairs, expectedPairs, adequate } = comparison.coverage;
    return `${String(pairs)} of ${String(expectedPairs)} pairs${adequate ? "" : " (not adequate)"}`;
}

function summaryGrid(comparison: PlaytestComparison): React.JSX.Element {
    const value = (label: string, content: React.ReactNode, dataAttributes?: Record<string, string>) =>
        React.createElement(DetailValue, { label, ...(dataAttributes && { dataAttributes }) }, content);
    return React.createElement(
        DetailGrid,
        { columns: 3, label: "Comparison" },
        value("Experiment", comparison.experimentId),
        value("Builds", `${shortBuild(comparison.reference.build)} → ${shortBuild(comparison.candidate.build)}`),
        value("Benchmark", `${comparison.benchmark.benchmarkId} v${String(comparison.benchmark.version)}`),
        value("Conditions", MODE_LABELS[comparison.mode], { "data-comparison-mode": comparison.mode }),
        value("Coverage", coverageLabel(comparison)),
        value("Decision", decisionBadge(comparison.decision), { "data-comparison-decision": comparison.decision })
    );
}

export interface PlaytestingCompareProperties {
    readonly scope: PlaytestingScope;
    /**
  The comparison the address names, or the newest one; null when the named
  one does not exist or could not be read, or none exists.
  */
    readonly comparison: PlaytestComparison | null;
    /**
  Why the named comparison could not be read; null when it was read, does
  not exist, or none was named.
  */
    readonly readFailure: string | null;
    /**
  The workspace's comparisons on this page, to switch between.
  */
    readonly comparisons: readonly PlaytestComparison[];
    readonly total: number;
}

function emptyMessage(selectedComparisonId: string | null, readFailure: string | null): string {
    if (selectedComparisonId === null) {
        return "No build comparison has run in this workspace. A comparison runs an experiment registered against a frozen benchmark.";
    }
    if (readFailure !== null) return `The comparison ${selectedComparisonId} could not be read: ${readFailure}`;
    return `The comparison ${selectedComparisonId} does not exist in this workspace.`;
}

export function PlaytestingCompare({ scope, comparison, readFailure, comparisons, total }: PlaytestingCompareProperties): React.JSX.Element {
    if (comparison === null) {
        const message = emptyMessage(scope.selectedComparisonId, readFailure);
        return React.createElement(
            "section",
            { className: "flex flex-col gap-4", "data-playtesting-compare": "empty", "aria-label": "Build comparison" },
            React.createElement("p", { className: MUTED_BODY_CLASS }, message),
            otherComparisons(scope, comparisons, total)
        );
    }
    const others = comparisons.filter((entry) => entry.comparisonId !== comparison.comparisonId);
    return React.createElement(
        "section",
        { className: "flex flex-col gap-4", "data-playtesting-compare": comparison.comparisonId, "aria-label": "Build comparison" },
        summaryGrid(comparison),
        React.createElement("p", { className: MUTED_BODY_CLASS }, comparison.decisionReason),
        reasonsSection(comparison),
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Measures"),
        measuresTable(comparison),
        React.createElement(
            "p",
            { className: MUTED_BODY_CLASS, "data-comparison-disposition": comparison.disposition?.disposition ?? "none" },
            `${dispositionLabel(comparison)}. A disposition is a decision record; AutoDev deploys nothing.`
        ),
        otherComparisons(scope, others, total)
    );
}
