import type {
    ControlApiPlaytestingEpisodeDetailResponse,
    PlaytestDiscoverySessionReview,
    PlaytestEpisode,
    PlaytestingReadWindowOutput,
    PlaytestJsonValue,
    PlaytestPlayerEvidenceReference,
    PlaytestReviewClaim,
    PlaytestReviewSectionStatus,
    PlaytestSessionReview
} from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { Icon } from "../../components/icons/Icon.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { EmptyState } from "../../components/status/EmptyState.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, NOT_OBSERVED_VALUE, StatusBadge } from "../../components/status/StatusBadge.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import {
    ACTION_LINK_CLASS,
    MONO_ID_CLASS,
    MONO_META_CLASS,
    MONO_VALUE_CLASS,
    MUTED_BODY_CLASS,
    MUTED_META_CLASS,
    SECTION_LABEL_CLASS,
    VERBATIM_DATA_ATTRIBUTE,
    VERBATIM_DATA_VALUE
} from "../../components/ui/text-classes.ts";
import {
    defaultEpisodeInspectionStep,
    durationLabel,
    executionSourceSummary,
    executionStatusBadge,
    gameOutcomeBadge
} from "./playtesting-episode-presentation.ts";
import {
    executionModeLabel,
    executionStateExplanation,
    missingReasonLabel,
    playerDebriefStatusLabel,
    policyLabel,
    reviewSectionStatusLabel,
    reviewSectionStatusTone,
    RUNTIME_FAILURE_TERMINATION_REASON,
    runtimeFailureExplanation as runtimeFailureSentence
} from "./playtesting-labels.ts";
import { playtestingAnalyzeEpisodeHref, playtestingEpisodeHref, playtestingInspectorBackHref, type PlaytestingScope } from "./playtesting-url.ts";
import { PlaytestingSessionLiveWatch } from "./PlaytestingSessionLiveWatch.ts";
import { PlaytestingSpectatorAnalystButton } from "./PlaytestingSpectatorAnalystButton.ts";

/**
The surfaces the spectator renders.

They are repeated across the step controls and the panels around them, and
a control that is styled one way in one place and another way in the next
is a control the operator cannot read.
*/
const DISABLED_STEP_BUTTON_CLASS = "rounded-md border border-border px-2.5 py-1 text-xs text-fg-muted/40 cursor-not-allowed";
const STEP_BUTTON_CLASS =
    "rounded-md border border-border bg-surface-raised px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface hover:text-accent transition";
const STEP_BUTTON_INNER_CLASS = "inline-flex items-center gap-1";
const RAISED_PANEL_CLASS = "rounded-lg border border-border bg-surface-raised p-3";
const SURFACE_PANEL_CLASS = "rounded-lg border border-border bg-surface p-3";

const EVIDENCE_LINK_CLASS = `text-xs ${ACTION_LINK_CLASS}`;

/**
The heading of a panel that names what the panel is about.

Two panels in the playtest record -- the intention and the effect it was
predicted to have -- are headed in the accent colour with an icon beside the
name, while every other label in the Console is the quiet muted one. The
accent is the whole difference between these two and the rest, so it is the
one thing they spell here rather than the muted colour they do not carry.
*/
const ACCENT_PANEL_LABEL_CLASS = "flex items-center gap-1.5 text-xs font-semibold text-accent uppercase tracking-wider";

/**
A label on the densest surface in the Console: the claim kind inside a
synthesis card.

It is the section label at the `meta` step, which exists for exactly these
dense panels, and its tracking matches every other label so that a label
never changes width between one surface and the next.
*/
const META_LABEL_CLASS = "text-meta font-semibold uppercase tracking-wider text-fg-muted";

/**
The word for a fact the record does not carry.

"Not observed" is a measurement that was taken and found nothing; "Not
recorded" is a fact that was never captured. A cockpit that fills an
unrecorded field with a plausible sentence is not a cockpit, it is a
narrator -- and a reader who trusts it is reading something the run never
observed. The trace reader below already keeps absence as absence all the
way through; the view has to keep that promise.
*/
const NOT_RECORDED_LABEL = "Not recorded";

/**
How many visible controls are named before the rest are counted.
*/
const VISIBLE_CONTROL_PREVIEW_COUNT = 6;

/**
A JSON object read off a recorded trace line.
*/
type TraceRecord = Readonly<Record<string, unknown>>;

export interface PlaytestingSessionViewProperties {
    readonly detail: ControlApiPlaytestingEpisodeDetailResponse;
    readonly scope: PlaytestingScope;
    readonly window: PlaytestingReadWindowOutput | null;
    readonly windowUnavailable?: string | undefined;
}

function heading(id: string, title: string): React.JSX.Element {
    return React.createElement("h2", { id, className: SECTION_HEADING_CLASS }, title);
}

function renderJson(value: PlaytestJsonValue): string {
    return JSON.stringify(value, null, 2);
}

/**
Keys that name a nested object, used to read an identifier out of one.
*/
const NAMED_SCALAR_KEYS = ["actionId", "eventId", "phaseId", "id", "name", "type"] as const;

function asTraceRecord(value: unknown): TraceRecord | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }
    return value as TraceRecord;
}

/**
The recorded scalar behind one field, or null when the line does not record
it. A nested object is read through its own identifier field, so an action
object still yields its actionId. Anything richer than a scalar or a named
object is left to the full JSON disclosure rather than summarized: a summary
that guesses at structure would be an explanation the trace never made.
*/
function recordedScalar(value: unknown): string | null {
    if (typeof value === "string") {
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : null;
    }
    if (typeof value === "number") {
        return Number.isFinite(value) ? String(value) : null;
    }
    if (typeof value === "boolean") return String(value);
    const record = asTraceRecord(value);
    if (record === null) return null;
    for (const key of NAMED_SCALAR_KEYS) {
        const text = recordedScalar(record[key]);
        if (text !== null) return text;
    }
    return null;
}

function readRecordField(record: TraceRecord | null, keys: readonly string[]): string | null {
    if (record === null) return null;
    for (const key of keys) {
        if (!Object.hasOwn(record, key)) continue;
        const text = recordedScalar(record[key]);
        if (text !== null) return text;
    }
    return null;
}

/**
First recorded value for these keys, scanning the given records in order.
*/
function readRecorded(records: readonly (TraceRecord | null)[], keys: readonly string[]): string | null {
    for (const record of records) {
        const text = readRecordField(record, keys);
        if (text !== null) return text;
    }
    return null;
}

/**
The scan dimensions of one trace line, each read only from fields the line
actually records. Every dimension can legitimately be absent -- a line that
records only an event id has no action -- so absence stays null all the way
to the view, which reports it as unrecorded rather than filling it in.
*/
interface TraceStepFacts {
    readonly step: number | null;
    readonly lineKind: string | null;
    readonly eventType: string | null;
    readonly eventId: string | null;
    readonly actionId: string | null;
    readonly phase: string | null;
    readonly tick: string | null;
    readonly severity: string | null;
    readonly intention: string | null;
    readonly predictedVisibleEffect: string | null;
    readonly reasonCode: string | null;
    readonly visibleControls: readonly string[];
    readonly visibleWarnings: readonly string[];
    readonly visiblePhase: string | null;
    readonly visibleProgress: string | null;
    readonly frameId: string | null;
    /**
  The failure the runtime recorded against this step, if it recorded one.
  
  A step the runtime ended on carries the code it ended with, and that code
  is the only place the run's own cause is written down. The episode's own
  state says only that the run failed; the cause is here.
  */
    readonly runtimeFailureCode: string | null;
    /**
  How much of the screen the decision backend was asked about.
  
  The offer is the choice the backend made from, and its bound is the
  choice contract's: a screen with more actionable controls than the
  contract carries leaves some of them out of the question. A reader needs
  that number to tell "it did not choose that button" from "it was never
  asked about that button". Null when the step records no offer.
  */
    readonly offeredCandidates: number | null;
    readonly actionableControls: number | null;
    readonly controlsNotOffered: number | null;
}

/**
A recorded count, or null when the line does not record it.

A count is a count: a line that records one records a whole number, and a
value that is not one is left unread rather than rounded into a number the
trace never wrote.
*/
function recordedCount(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function recordedValues(records: readonly (TraceRecord | null)[], keys: readonly string[]): string | null {
    if (records.length === 0) return null;
    if (records.length === 1) return readRecordField(records[0]!, keys);
    const seen = new Set<string>();
    for (const record of records) {
        const value = readRecordField(record, keys);
        if (value !== null) seen.add(value);
    }
    return seen.size > 0 ? [...seen].join(", ") : null;
}

function traceStepFacts(entry: PlaytestJsonValue): TraceStepFacts {
    const top = asTraceRecord(entry);
    const nestedEvent = asTraceRecord(top?.event);
    const events = Array.isArray(top?.events) ? top.events.map(asTraceRecord) : nestedEvent === null ? [] : [nestedEvent];
    const action = asTraceRecord(top?.action);
    const phase = asTraceRecord(top?.phase);
    const visibleObservation = asTraceRecord(top?.visibleObservation);
    const preActionPrediction = asTraceRecord(top?.preActionPrediction);
    const authoritativeOutcome = asTraceRecord(top?.authoritativeOutcome);
    const offer = asTraceRecord(authoritativeOutcome?.offer);
    const visibleControls: string[] = [];
    if (Array.isArray(visibleObservation?.controls)) {
        for (const control of visibleObservation.controls as readonly unknown[]) {
            const rec = asTraceRecord(control);
            const name = recordedScalar(rec?.name) ?? recordedScalar(rec?.controlId);
            if (name !== null) visibleControls.push(name);
        }
    }
    const visibleWarnings: string[] = [];
    if (Array.isArray(visibleObservation?.warnings)) {
        for (const rawWarning of visibleObservation.warnings as readonly unknown[]) {
            const warning = recordedScalar(rawWarning);
            if (warning !== null) visibleWarnings.push(warning);
        }
    }
    const frameReferences = Array.isArray(top?.frameRefs) ? top.frameRefs : null;
    let frameId = frameReferences === null ? null : readRecorded(frameReferences.map(asTraceRecord), ["id", "artifactId"]);
    if (frameId === null) {
        frameId = readRecordField(top, ["frameId"]);
    }

    return {
        step: stepFor(entry),
        lineKind: readRecordField(top, ["type", "kind", "recordType"]),
        // Game traces commonly record an ordered `events` array rather than one
        // nested event. Summarize only names and IDs that are actually present.
        eventType: recordedValues(events, ["type", "name", "eventType"]) ?? readRecordField(top, ["eventType", "eventName", "eventKind"]),
        eventId: recordedValues(events, ["eventId", "id"]) ?? readRecordField(top, ["eventId"]),
        actionId: readRecordField(action, ["actionId", "name", "id"]) ?? readRecordField(top, ["selectedActionId", "actionId", "action"]),
        phase:
            readRecordField(phase, ["phaseId", "name", "id"]) ??
            readRecordField(top, ["phaseId", "phase", "stage"]) ??
            readRecordField(visibleObservation, ["phaseId", "phase"]),
        tick: readRecordField(top, ["tick", "tickIndex", "logicalTick"]) ?? recordedValues(events, ["tick", "tickIndex"]),
        severity: readRecordField(top, ["severity", "level"]) ?? recordedValues(events, ["severity", "level"]),
        intention: readRecordField(preActionPrediction, ["intention", "intent", "goal"]),
        predictedVisibleEffect: readRecordField(preActionPrediction, ["predictedVisibleEffect", "prediction", "effect"]),
        reasonCode: readRecordField(preActionPrediction, ["reasonCode", "tacticalReason", "reason"]),
        visibleControls,
        visibleWarnings,
        visiblePhase: readRecordField(visibleObservation, ["phase", "phaseId"]),
        visibleProgress: readRecordField(visibleObservation, ["progress"]),
        frameId,
        runtimeFailureCode: readRecordField(authoritativeOutcome, ["runtimeFailureCode", "failureCode"]),
        offeredCandidates: recordedCount(offer?.candidatesOffered),
        actionableControls: recordedCount(offer?.actionableControls),
        controlsNotOffered: recordedCount(offer?.controlsNotOffered)
    };
}

function stepFor(entry: PlaytestJsonValue): number | null {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const record = entry as Readonly<Record<string, unknown>>;
    if (Number.isSafeInteger(record.step) && (record.step as number) >= 0) {
        return record.step as number;
    }
    const event = record.event;
    if (
        typeof event === "object" &&
        event !== null &&
        !Array.isArray(event) &&
        Number.isSafeInteger((event as Readonly<Record<string, unknown>>).step)
    ) {
        return (event as Readonly<Record<string, unknown>>).step as number;
    }
    return null;
}

function metricTable(episode: ControlApiPlaytestingEpisodeDetailResponse["record"]): React.JSX.Element {
    type Metric = (typeof episode.metrics)[number];
    const columns: ColumnDef<DataTableFeatures, Metric, unknown>[] = [
        {
            id: "metric",
            header: "Metric",
            cell: ({ row: { original: metric } }) => (metric.phaseId === null ? metric.metricId : `${metric.metricId} · ${metric.phaseId}`),
            meta: { rowHeader: true, weight: 220, align: "tokens" }
        },
        {
            id: "estimate",
            header: "Estimate",
            cell: ({ row: { original: metric } }) =>
                React.createElement(
                    "span",
                    { className: "font-mono" },
                    metric.estimate === null
                        ? React.createElement(StatusBadge, {
                              status: NOT_OBSERVED_STATUS,
                              label: NOT_OBSERVED_LABEL
                          })
                        : `${metric.estimate} ${metric.unit}`
                ),
            meta: { weight: 160, align: "tokens" }
        },
        {
            id: "numerator-denominator",
            header: "Numerator / denominator",
            cell: ({ row: { original: metric } }) =>
                React.createElement("span", { className: "font-mono" }, `${metric.numerator} / ${metric.denominator}`),
            meta: { weight: 220, align: "tokens" }
        },
        {
            id: "coverage",
            header: "Coverage",
            cell: ({ row: { original: metric } }) => `${metric.coverage} · ${metric.independentUnits} independent units`,
            meta: { weight: 220, align: "prose" }
        }
    ];
    return React.createElement<DataTableProperties<Metric>>(DataTable, {
        data: episode.metrics,
        columns,
        keyExtractor: (metric) => `${metric.metricId}:${metric.metricVersion}:${metric.phaseId ?? "episode"}`,
        emptyMessage: "No deterministic metric results were recorded for this episode.",
        label: "Deterministic episode metrics"
    });
}

interface DecodedTraceWindow {
    readonly window: PlaytestingReadWindowOutput;
    readonly entries: readonly PlaytestJsonValue[];
    readonly facts: readonly TraceStepFacts[];
    readonly steps: readonly number[];
    readonly factsByStep: ReadonlyMap<number, TraceStepFacts>;
    readonly firstRuntimeFailure: TraceStepFacts | null;
}

function parseNdjsonEntries(bytesBase64: string): PlaytestJsonValue[] {
    const text = Buffer.from(bytesBase64, "base64").toString("utf8");
    const entries: PlaytestJsonValue[] = [];
    let lineStart = 0;
    while (lineStart < text.length) {
        const newline = text.indexOf("\n", lineStart);
        const lineEnd = newline === -1 ? text.length : newline;
        if (lineEnd > lineStart) {
            entries.push(JSON.parse(text.slice(lineStart, lineEnd)) as PlaytestJsonValue);
        }
        lineStart = lineEnd + 1;
    }
    return entries;
}

/**
Decode the bounded NDJSON window once per render and extract per-entry facts,
sorted distinct steps, and step/failure indices in a single pass.
*/
function decodeTraceWindow(window: PlaytestingReadWindowOutput | null): DecodedTraceWindow | null {
    if (window === null) return null;
    const entries = parseNdjsonEntries(window.bytesBase64);
    const facts: TraceStepFacts[] = [];
    const factsByStep = new Map<number, TraceStepFacts>();
    const steps: number[] = [];
    let isSorted = true;
    let previousStep = -1;
    let firstRuntimeFailure: TraceStepFacts | null = null;

    for (const entry of entries) {
        const stepFacts = traceStepFacts(entry);
        facts.push(stepFacts);

        const step = stepFacts.step;
        if (step !== null && !factsByStep.has(step)) {
            factsByStep.set(step, stepFacts);
            steps.push(step);
            if (step < previousStep) isSorted = false;
            previousStep = step;
        }
        if (firstRuntimeFailure === null && stepFacts.runtimeFailureCode !== null) {
            firstRuntimeFailure = stepFacts;
        }
    }

    if (!isSorted) {
        steps.sort((left, right) => left - right);
    }

    return { window, entries, facts, steps, factsByStep, firstRuntimeFailure };
}

/**
Previous/next navigation across the steps this window already fetched. It
moves by link rather than by client state so the step stays address state --
workspace, filters and the originating list cursor all survive the move, and
a shared URL still reproduces the step an analyst was reading. Navigation
never leaves the fetched window: a step outside it is not a step this page
has evidence for.
*/
function stepNavigation(scope: PlaytestingScope, episodeId: string, decoded: DecodedTraceWindow): React.JSX.Element {
    const { window, steps } = decoded;
    const current = scope.step;
    const previous = current === null ? null : (steps.findLast((step) => step < current) ?? null);
    const next = current === null ? (steps[0] ?? null) : (steps.find((step) => step > current) ?? null);
    const control = (direction: "prev" | "next", target: number | null, label: string): React.JSX.Element =>
        target === null
            ? React.createElement(
                  "span",
                  {
                      className: "text-xs text-fg-muted opacity-60",
                      "aria-disabled": "true",
                      [`data-playtest-step-${direction}`]: "disabled"
                  },
                  label
              )
            : React.createElement(
                  NavigationLink,
                  {
                      href: playtestingEpisodeHref(scope, episodeId, target),
                      className: `text-xs ${ACTION_LINK_CLASS}`,
                      dataAttributes: {
                          [`data-playtest-step-${direction}`]: String(target)
                      }
                  },
                  `${label} · step ${target}`
              );
    return React.createElement(
        "nav",
        {
            className: "mb-3 flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-surface-raised px-3 py-2",
            "aria-label": "Trace step navigation"
        },
        control("prev", previous, "← Previous step"),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            `${current === null ? "No step selected" : `Step ${current}`} · this window covers recorded steps ${window.fromStep}–${window.toStep} · ${steps.length} indexed step${steps.length === 1 ? "" : "s"}`
        ),
        control("next", next, "Next step →")
    );
}

/**
One scan dimension of a trace line, or an explicit unrecorded state.
*/
function traceFact(label: string, fact: string, value: string | null): React.JSX.Element {
    return React.createElement(
        "div",
        {
            className: "rounded border border-border px-3 py-2",
            "data-trace-fact": fact
        },
        React.createElement("dt", { className: SECTION_LABEL_CLASS }, label),
        value === null
            ? React.createElement(
                  "dd",
                  {
                      className: `mt-1 ${MUTED_META_CLASS}`,
                      "data-trace-fact-state": "unrecorded"
                  },
                  "Not recorded"
              )
            : React.createElement("dd", { className: `mt-1 break-words ${MONO_VALUE_CLASS}` }, value)
    );
}

/**
One-line human reading of a trace line, assembled from recorded fields.
*/
function stepSummaryLine(facts: TraceStepFacts): string {
    const parts: string[] = [];
    if (facts.eventType !== null) parts.push(`${facts.eventType.includes(", ") ? "Events" : "Event"} ${facts.eventType}`);
    if (facts.eventId !== null) parts.push(`${facts.eventId.includes(", ") ? "event IDs" : "event"} ${facts.eventId}`);
    if (facts.actionId !== null) parts.push(`Selected action ${facts.actionId}`);
    if (facts.phase !== null) parts.push(`Phase ${facts.phase}`);
    if (facts.tick !== null) parts.push(`Tick ${facts.tick}`);
    if (facts.severity !== null) parts.push(`Severity ${facts.severity}`);
    return parts.length > 0
        ? parts.join(" · ")
        : "No event, selected action or phase is recorded on this line. Open the recorded JSON to see every field it carries.";
}

/**
The raw line is always secondary to the readable step summary.
*/
function recordedJsonDisclosure(step: number | null, entry: PlaytestJsonValue): React.JSX.Element {
    return React.createElement(
        "details",
        {
            className: "mt-2 rounded border border-border bg-surface-raised p-3",
            "data-playtest-json": "true",
            // The recorded frame is quoted, not rendered. Its own moments carry the
            // wire's spelling, and reformatting them would make the operator's copy
            // of the record a different record.
            [VERBATIM_DATA_ATTRIBUTE]: VERBATIM_DATA_VALUE
        },
        React.createElement("summary", { className: "cursor-pointer text-xs font-medium text-fg-muted" }, "Recorded JSON"),
        React.createElement(
            "pre",
            {
                className: "mt-2 max-h-80 overflow-auto rounded bg-surface p-3 text-xs leading-5 text-fg",
                "aria-label": step === null ? "Unindexed trace data" : `Recorded data for step ${step}`
            },
            renderJson(entry)
        )
    );
}

function episodeStepHeader(facts: TraceStepFacts, isSelected: boolean, scope: PlaytestingScope, episodeId: string): React.JSX.Element {
    const step = facts.step;
    const title = React.createElement("h3", { className: "text-sm font-semibold" }, step === null ? "Unindexed trace entry" : `Step ${step}`);
    const summary = React.createElement("p", { className: "mt-1 text-sm text-fg" }, stepSummaryLine(facts));
    const titleAndSummary = React.createElement("div", null, title, summary);
    const navigation =
        step === null
            ? React.createElement(StatusBadge, {
                  status: NOT_OBSERVED_STATUS,
                  label: "Step not observed"
              })
            : React.createElement(
                  NavigationLink,
                  {
                      href: playtestingEpisodeHref(scope, episodeId, step),
                      className: EVIDENCE_LINK_CLASS
                  },
                  isSelected ? "Selected step" : "Open this step"
              );

    return React.createElement("div", { className: "mb-2 flex flex-wrap items-center justify-between gap-2" }, titleAndSummary, navigation);
}

function episodeStepDetails(entry: PlaytestJsonValue, facts: TraceStepFacts, isSelected: boolean): React.JSX.Element {
    const step = facts.step;
    const summary = React.createElement("summary", { className: "cursor-pointer text-xs font-medium text-fg-muted" }, "Step details");
    const factsGrid = React.createElement(
        DetailGrid,
        { columns: 4, className: "mt-2" },
        traceFact("Event", "event", facts.eventType),
        traceFact("Event id", "event-id", facts.eventId),
        traceFact("Selected action", "action", facts.actionId),
        traceFact("Phase", "phase", facts.phase),
        facts.tick === null ? null : traceFact("Tick", "tick", facts.tick),
        facts.severity === null ? null : traceFact("Severity", "severity", facts.severity),
        facts.lineKind === null ? null : traceFact("Line type", "line-type", facts.lineKind)
    );
    const disclosure = recordedJsonDisclosure(step, entry);

    return React.createElement(
        "details",
        {
            className: "mt-2 rounded-md border border-border px-3 py-2",
            open: isSelected,
            "data-playtest-step-details": step === null ? "unindexed" : String(step)
        },
        summary,
        factsGrid,
        disclosure
    );
}

function episodeStepRow(
    entry: PlaytestJsonValue,
    facts: TraceStepFacts,
    index: number,
    episodeId: string,
    scope: PlaytestingScope
): React.JSX.Element {
    const step = facts.step;
    const isSelected = step !== null && scope.step === step;
    const header = episodeStepHeader(facts, isSelected, scope, episodeId);
    const details = episodeStepDetails(entry, facts, isSelected);

    return React.createElement(
        "li",
        {
            key: `${step ?? "unindexed"}:${index}`,
            className: `border-b py-3 last:border-b-0 ${isSelected ? "rounded-md border border-accent bg-surface-raised px-3" : "border-border"}`,
            ...(isSelected && { "aria-current": "step" }),
            "data-playtest-step": step === null ? "unindexed" : String(step)
        },
        header,
        details
    );
}

function episodeSteps(
    detail: ControlApiPlaytestingEpisodeDetailResponse,
    scope: PlaytestingScope,
    decoded: DecodedTraceWindow | null,
    unavailable: string | undefined
): React.JSX.Element {
    const episode = detail.record;
    if (episode.trace === null) {
        return React.createElement(EmptyState, {
            message: "No trace artifact is linked to this episode. A replay cannot be reconstructed from the summary alone."
        });
    }
    if (unavailable) {
        return React.createElement(EmptyState, {
            message: `Trace window unavailable: ${unavailable}`
        });
    }
    if (decoded === null) {
        return React.createElement(EmptyState, {
            message: "The selected trace window has not been loaded. No event or frame content is inferred."
        });
    }
    const { entries, facts, window } = decoded;
    if (entries.length === 0) {
        return React.createElement(EmptyState, {
            message: `No trace entries were returned for steps ${window.fromStep}–${window.toStep}.`
        });
    }

    const rows = entries.map((entry, index) => episodeStepRow(entry, facts[index]!, index, episode.episodeId, scope));
    const navigation = stepNavigation(scope, episode.episodeId, decoded);
    const stepList = React.createElement(
        "ol",
        {
            className: "flex flex-col gap-3",
            "aria-label": `Episode steps ${window.fromStep} through ${window.toStep}`
        },
        ...rows
    );
    return React.createElement(React.Fragment, null, navigation, stepList);
}

function reviewPanel(detail: ControlApiPlaytestingEpisodeDetailResponse, scope: PlaytestingScope): React.JSX.Element {
    const review = detail.latestReview;
    if (review === null) {
        return React.createElement(EmptyState, {
            message:
                detail.latestDiscoveryReview === null
                    ? "No analyst review is recorded. This is not a negative review or a score of zero."
                    : "An unscored visual discovery review is shown separately. No confirmatory/scored review is recorded."
        });
    }
    const completenessSection = (
        title: string,
        status: PlaytestReviewSectionStatus,
        explanation: string,
        children: readonly React.ReactNode[] = []
    ): React.JSX.Element =>
        React.createElement(
            "li",
            {
                className: "space-y-1",
                "data-review-completeness-section": title.toLowerCase().replaceAll(" ", "-")
            },
            React.createElement("h4", { className: "font-medium" }, title),
            React.createElement(StatusBadge, {
                status: reviewSectionStatusTone(status),
                label: reviewSectionStatusLabel(status)
            }),
            explanation.length > 0 ? React.createElement("p", { className: MUTED_BODY_CLASS }, explanation) : null,
            ...children
        );
    const completeness = review.reportCompleteness;
    const crossSessionContext = completeness.crossSessionContext;
    const crossSessionExplanation =
        crossSessionContext.status === "available"
            ? `Cites ${crossSessionContext.evidenceRefs.length} packet-supplied sibling episode${crossSessionContext.evidenceRefs.length === 1 ? "" : "s"}.`
            : crossSessionContext.reason;
    const crossSessionEvidence =
        crossSessionContext.status === "available"
            ? crossSessionContext.evidenceRefs.map((reference, index) =>
                  React.createElement(
                      "li",
                      { key: `${reference.id}:${index}` },
                      React.createElement(
                          NavigationLink,
                          {
                              href: playtestingEpisodeHref(scope, reference.id, null),
                              className: EVIDENCE_LINK_CLASS,
                              dataAttributes: {
                                  "data-cross-session-episode": reference.id
                              }
                          },
                          `episode ${reference.id}`
                      )
                  )
              )
            : [];
    const alternativeSection = completenessSection(
        "Alternative explanations",
        completeness.alternatives.status,
        completeness.alternatives.status === "provided" ? "Competing explanations are listed below." : completeness.alternatives.reason,
        review.alternativeExplanations.map((alternative, index) =>
            React.createElement("p", { key: `alternative:${index}`, className: "text-sm" }, alternative)
        )
    );
    const experimentSection = completenessSection(
        "Experiments",
        completeness.experiments.status,
        completeness.experiments.status === "proposed" ? "Proposed tests and their falsifiers are listed below." : completeness.experiments.reason,
        review.experiments.map((experiment, index) =>
            React.createElement(
                "div",
                {
                    key: `experiment:${index}`,
                    className: "rounded border border-border p-2 text-sm"
                },
                React.createElement("p", {}, experiment.hypothesis),
                React.createElement("p", { className: MUTED_META_CLASS }, `Falsifier: ${experiment.falsifier}`),
                React.createElement("p", { className: MUTED_META_CLASS }, `Controls: ${experiment.controls.join(", ")}`),
                React.createElement("p", { className: MUTED_META_CLASS }, `Metric: ${experiment.metricId} · Budget: ${experiment.budget}`)
            )
        )
    );
    const followUpDetail = completeness.followUp.status === "proposed" ? completeness.followUp.text : completeness.followUp.reason;
    const completenessPanel = React.createElement(
        "section",
        { className: "space-y-2", "aria-label": "Review completeness" },
        React.createElement("h3", { className: "font-semibold" }, "Review completeness and follow-up"),
        React.createElement(
            "ul",
            { className: "grid gap-3 sm:grid-cols-2" },
            completenessSection("Cross-session context", crossSessionContext.status, crossSessionExplanation, crossSessionEvidence),
            alternativeSection,
            experimentSection,
            completenessSection("Follow-up", completeness.followUp.status, followUpDetail)
        )
    );
    const renderClaims = (
        kind: "observation" | "interpretation",
        claims: readonly PlaytestReviewClaim[],
        className: string
    ): React.JSX.Element | null =>
        claims.length === 0
            ? null
            : React.createElement(
                  "ul",
                  { className, "data-review-claim-kind": kind },
                  ...claims.map((claim, index) =>
                      React.createElement(
                          "li",
                          { key: `${kind}:${index}`, className: "space-y-1" },
                          React.createElement("p", {}, claim.text),
                          claim.evidenceRefs.length > 0
                              ? React.createElement(
                                    "ul",
                                    { className: "flex flex-wrap gap-2 pl-3" },
                                    ...claim.evidenceRefs.map((reference, referenceIndex) =>
                                        React.createElement(
                                            "li",
                                            { key: `${reference.id}:${referenceIndex}` },
                                            React.createElement(
                                                NavigationLink,
                                                {
                                                    href: playtestingEpisodeHref(
                                                        scope,
                                                        reference.kind === "episode" ? reference.id : detail.record.episodeId,
                                                        reference.step ?? null
                                                    ),
                                                    className: EVIDENCE_LINK_CLASS,
                                                    dataAttributes: {
                                                        "data-review-claim-evidence": reference.id
                                                    }
                                                },
                                                `${reference.kind} ${reference.id}`
                                            )
                                        )
                                    )
                                )
                              : React.createElement(StatusBadge, {
                                    status: NOT_OBSERVED_STATUS,
                                    label: "No citations recorded"
                                })
                      )
                  )
              );
    return React.createElement(
        "div",
        { className: "flex flex-col gap-4", "data-review-status": review.status },
        React.createElement("p", { className: "text-sm leading-6" }, review.chronologicalSummary),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "Review ",
            // The review id and the rubric hash are the two runs on the line that
            // cannot break on their own, and they are what the line says: which
            // review, against which rubric. They break between characters rather
            // than being shortened, because a shortened digest is a different claim.
            React.createElement("span", { className: "break-all" }, review.reviewId),
            " · rubric ",
            React.createElement("span", { className: "break-all" }, review.rubricHash),
            ` · ${review.measurementVersion}`
        ),
        completenessPanel,
        review.anchors.length === 0
            ? React.createElement(EmptyState, {
                  variant: "inline",
                  message: "No dimension anchors were recorded."
              })
            : React.createElement(
                  "ul",
                  { className: "grid gap-3 sm:grid-cols-2" },
                  ...review.anchors.map((anchor) =>
                      React.createElement(
                          "li",
                          {
                              key: `${anchor.dimensionId}:${anchor.version}`,
                              className: "rounded border border-border bg-surface-raised p-3"
                          },
                          React.createElement(
                              "div",
                              {
                                  className: "flex flex-wrap items-center justify-between gap-2"
                              },
                              React.createElement("h3", { className: "font-medium" }, anchor.dimensionId),
                              anchor.score === null
                                  ? React.createElement(StatusBadge, {
                                        status: NOT_OBSERVED_STATUS,
                                        label: NOT_OBSERVED_LABEL
                                    })
                                  : React.createElement("span", { className: "font-mono" }, `${anchor.score} / 4`)
                          ),
                          React.createElement("p", { className: "mt-2 text-sm text-fg-muted" }, anchor.rationale),
                          anchor.evidenceRefs.length > 0
                              ? React.createElement(
                                    "ul",
                                    { className: "mt-2 flex flex-wrap gap-2" },
                                    ...anchor.evidenceRefs.map((reference, index) =>
                                        React.createElement(
                                            "li",
                                            { key: `${reference.id}:${index}` },
                                            React.createElement(
                                                NavigationLink,
                                                {
                                                    href: playtestingEpisodeHref(scope, detail.record.episodeId, reference.step ?? null),
                                                    className: EVIDENCE_LINK_CLASS,
                                                    dataAttributes: {
                                                        "data-review-evidence": reference.id
                                                    }
                                                },
                                                `${reference.kind} ${reference.id}`
                                            )
                                        )
                                    )
                                )
                              : React.createElement(StatusBadge, {
                                    status: NOT_OBSERVED_STATUS,
                                    label: "No citations"
                                })
                      )
                  )
              ),
        renderClaims("observation", review.observations, "list-disc space-y-2 pl-5 text-sm"),
        renderClaims("interpretation", review.interpretations, "list-disc space-y-2 pl-5 text-sm text-fg-muted")
    );
}

/**
The sentence that says which guard cut a truncated episode short.

Each limit and each guard is a different fact with a different consequence
for the operator, so each one is spelled out rather than summarised.
*/
function budgetTruncationSentence(episode: ControlApiPlaytestingEpisodeDetailResponse["record"], stopStep: number | null): string {
    if (stopStep !== null && episode.termination.reason === "loop-guard") {
        return `Runtime's loop guard stopped at step ${stopStep} after the same player-visible state and action repeated. That action was not executed. No terminal game outcome was observed; no win or loss is inferred.`;
    }
    switch (episode.termination.reason) {
        case "step-limit": {
            return `Runtime reached the episode step limit after ${episode.stepCount} executed decisions. No terminal game outcome was observed; no win or loss is inferred.`;
        }
        case "usage-budget": {
            return `The approved per-episode usage budget ran out after ${episode.stepCount} executed decisions, before the step cap was reached. No terminal game outcome was observed; no win or loss is inferred.`;
        }
        case "no-progress": {
            return `Runtime measured that the game showed the player nothing new for as long as the approved no-progress limit allowed, and ended the episode there. No terminal game outcome was observed; no win or loss is inferred.`;
        }
        default: {
            return "No terminal game outcome was observed. Runtime marked this episode budget-truncated; no win or loss is inferred. Inspect the last recorded steps to diagnose the stop.";
        }
    }
}

function truncationExplanation(episode: ControlApiPlaytestingEpisodeDetailResponse["record"], scope: PlaytestingScope): React.ReactNode {
    if (episode.status !== "budget-truncated") return null;
    // The guards that stop at a step are worth a link to it: the operator
    // reads the last recorded steps to see what the game was showing.
    const stopStep = episode.termination.reason === "loop-guard" || episode.termination.reason === "no-progress" ? episode.termination.step : null;
    const explanation = budgetTruncationSentence(episode, stopStep);
    return React.createElement(
        "p",
        {
            className: "rounded-md border border-warning/40 bg-surface-raised px-3 py-2 text-sm text-fg-muted",
            role: "status",
            "data-testid": "playtesting-truncation-explanation"
        },
        explanation,
        stopStep === null ? null : " ",
        stopStep === null
            ? null
            : React.createElement(
                  NavigationLink,
                  {
                      href: playtestingEpisodeHref(scope, episode.episodeId, stopStep),
                      className: `font-medium ${ACTION_LINK_CLASS}`,
                      dataAttributes: {
                          "data-playtesting-stop-step": String(stopStep)
                      }
                  },
                  `Inspect stop at step ${stopStep}`
              )
    );
}

/**
The notice for an episode the runtime ended because it refused the action.

A refusal that says the page moved is recovered from: the episode observes
the game again and continues, bounded by the approved budgets. An episode
ends on a refusal only when the refusal is final -- the action was not
allowed, the game needs setup, or the episode is out of budget -- so the
notice says that the run stopped on a refusal, at which step, and that no
game outcome was observed.
*/
function refusalExplanation(episode: ControlApiPlaytestingEpisodeDetailResponse["record"], scope: PlaytestingScope): React.ReactNode {
    if (episode.termination.reason !== "action-refused") return null;
    const explanation = executionStateExplanation(episode.status, episode.termination.reason);
    if (explanation === null) return null;
    const step = episode.termination.step;
    return React.createElement(
        "p",
        {
            className: "rounded-md border border-warning/40 bg-surface-raised px-3 py-2 text-sm text-fg-muted",
            role: "status",
            "data-testid": "playtesting-refusal-explanation"
        },
        explanation,
        step === null ? null : " ",
        step === null
            ? null
            : React.createElement(
                  NavigationLink,
                  {
                      href: playtestingEpisodeHref(scope, episode.episodeId, step),
                      className: `font-medium ${ACTION_LINK_CLASS}`,
                      dataAttributes: {
                          "data-playtesting-refused-step": String(step)
                      }
                  },
                  `Inspect the refused step ${String(step)}`
              )
    );
}

/**
The notice for an episode the runtime itself ended.

"Failed (infrastructure)" is the state machine's word, and it says that
something below the product broke without saying what. The cause the
Runtime recorded against the failing step does say what: the target could
not be reached, the decision backend's answer could not be read, the
approved budget ran out. Those are different facts with different
consequences, and an operator whose run dies needs the one they can act on.

The cause is read from the trace, because that is where the Runtime writes
it down. When the read window does not carry it, the notice says so rather
than guessing at a cause.
*/
function runtimeFailureExplanation(
    episode: ControlApiPlaytestingEpisodeDetailResponse["record"],
    scope: PlaytestingScope,
    decoded: DecodedTraceWindow | null
): React.ReactNode {
    if (episode.termination.reason !== RUNTIME_FAILURE_TERMINATION_REASON) {
        return null;
    }
    const failure = decoded?.firstRuntimeFailure ?? null;
    const explanation = failure === null ? null : runtimeFailureSentence(failure.runtimeFailureCode);
    const step = failure?.step ?? episode.termination.step;
    const body =
        explanation ??
        "The runtime ended this run and did not record which failure it was. No terminal game outcome was observed; no win or loss is inferred.";
    return React.createElement(
        "p",
        {
            className: "rounded-md border border-warning/40 bg-surface-raised px-3 py-2 text-sm text-fg-muted",
            role: "status",
            "data-testid": "playtesting-runtime-failure-explanation"
        },
        body,
        step === null ? null : " ",
        step === null
            ? null
            : React.createElement(
                  NavigationLink,
                  {
                      href: playtestingEpisodeHref(scope, episode.episodeId, step),
                      className: `font-medium ${ACTION_LINK_CLASS}`,
                      dataAttributes: {
                          "data-playtesting-failed-step": String(step)
                      }
                  },
                  `Inspect the failed step ${String(step)}`
              )
    );
}

function replayStatusBadge(status: ControlApiPlaytestingEpisodeDetailResponse["record"]["replayStatus"]): React.JSX.Element {
    if (status === "verified") {
        return React.createElement(StatusBadge, {
            status: "valid",
            label: "Replay verified"
        });
    }
    if (status === "trace-replayable") {
        return React.createElement(StatusBadge, {
            status: "configured",
            label: "Trace replayable"
        });
    }
    if (status === "invalid") {
        return React.createElement(StatusBadge, {
            status: "invalid",
            label: "Replay invalid"
        });
    }
    return React.createElement(StatusBadge, {
        status: NOT_OBSERVED_STATUS,
        label: status === "non-reproducible" ? "Non-reproducible" : "Unavailable"
    });
}

/**
One recorded status dimension in the compact summary strip.
*/
function statusTile(label: string, dimension: string, badge: React.JSX.Element): React.JSX.Element {
    return React.createElement(
        "div",
        {
            className: "flex min-w-0 flex-col items-start gap-1",
            "data-status-dimension": dimension
        },
        React.createElement("dt", { className: SECTION_LABEL_CLASS }, label),
        React.createElement("dd", null, badge)
    );
}

function recordedStatusValues(episode: ControlApiPlaytestingEpisodeDetailResponse["record"]): React.JSX.Element {
    const values = [
        ["Game outcome token", episode.outcome],
        ["Execution status token", episode.status],
        ["Replay integrity token", episode.replayStatus],
        ["Evidence completeness token", episode.completeness]
    ] as const;
    return React.createElement(
        "details",
        {
            className: "mt-2 text-xs",
            "data-recorded-session-status": "true",
            // The recorded values are quoted, not rendered -- they are the tokens
            // the Runtime stored, and the point of the disclosure is that they are
            // the stored ones.
            [VERBATIM_DATA_ATTRIBUTE]: VERBATIM_DATA_VALUE
        },
        React.createElement("summary", { className: "cursor-pointer text-fg-muted" }, "Recorded status values"),
        React.createElement(
            "dl",
            { className: "mt-2 flex flex-wrap gap-x-5 gap-y-2" },
            ...values.map(([label, value]) =>
                React.createElement(
                    "div",
                    { key: label, className: "flex gap-2" },
                    React.createElement("dt", { className: MUTED_META_CLASS }, label),
                    React.createElement("dd", { className: MONO_VALUE_CLASS }, value)
                )
            )
        )
    );
}

function compactStat(label: string, value: string | number): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "min-w-0 px-3" },
        React.createElement("dt", { className: SECTION_LABEL_CLASS }, label),
        React.createElement("dd", { className: "mt-1 break-words text-base font-semibold" }, value)
    );
}

/**
The badge for the episode's own completeness token. The token is mapped, not
interpreted: `partial` is a recorded gap and `unknown` is an unrecorded
dimension, so neither borrows the other's tone.
*/
function completenessBadge(completeness: ControlApiPlaytestingEpisodeDetailResponse["record"]["completeness"]): React.JSX.Element {
    if (completeness === "complete") {
        return React.createElement(StatusBadge, {
            status: "valid",
            label: "Complete"
        });
    }
    if (completeness === "partial") {
        return React.createElement(StatusBadge, {
            status: "unavailable",
            label: "Partial"
        });
    }
    return React.createElement(StatusBadge, {
        status: NOT_OBSERVED_STATUS,
        label: NOT_OBSERVED_LABEL
    });
}

/**
The step the spectator is on when the address does not name one.

The last recorded frame is the latest evidence of where the episode got
to, so that is where the spectator starts.
*/
function spectatorLatestStep(totalSteps: number, lastFrame: PlaytestEpisode["frames"][number] | undefined): number {
    const last = Math.max(totalSteps - 1, 0);
    if (lastFrame === undefined) return last;
    return lastFrame.step ?? lastFrame.frameIndex ?? last;
}

/**
The steps the spectator can move between.

A recorded window names its own steps; an episode with no window yet has
only the steps it has run.
*/
function spectatorAvailableSteps(decoded: DecodedTraceWindow | null, totalSteps: number): readonly number[] {
    if (decoded !== null && decoded.steps.length > 0) return decoded.steps;
    return Array.from({ length: Math.max(totalSteps, 1) }, (_, index) => index);
}

/**
The visible controls of one step, bounded.

A screen can carry thirty controls, and their accessible names run to
fifteen hundred characters; joined into one line they are a wall a reader
can neither use nor skip. The first few are named, the rest are counted,
and the whole list stays one disclosure away. A step that recorded no
controls says so: a screen with no controls and a screen whose controls
were never captured are different facts.

The names are listed rather than run together. A game's own accessible
name for a control can be a whole sentence -- "Breakneck GP - #1 -
Position 5 - Lap 4, 65% of the lap - Delta +7.6 seconds" -- and six of
those joined with separators is a paragraph nobody can scan. One name per
line is a list a reader can skip down.
*/
function visibleControlList(names: readonly string[], className: string): React.JSX.Element {
    const items = names.map((name, index) => React.createElement("li", { key: `${String(index)}:${name}` }, name));
    return React.createElement("ul", { className }, ...items);
}

function visibleControlsSummary(names: readonly string[]): React.JSX.Element {
    if (names.length === 0) {
        return React.createElement("p", { className: "mt-1 text-xs text-fg" }, NOT_RECORDED_LABEL);
    }
    const shown = names.slice(0, VISIBLE_CONTROL_PREVIEW_COUNT);
    const hidden = names.length - shown.length;
    const shownList = visibleControlList(shown, "space-y-0.5");
    const moreControls =
        hidden > 0
            ? React.createElement(
                  "details",
                  { className: MUTED_META_CLASS },
                  React.createElement("summary", null, `${String(hidden)} more ${hidden === 1 ? "control" : "controls"} observed`),
                  visibleControlList(names.slice(shown.length), "mt-1 space-y-0.5")
              )
            : null;

    return React.createElement("div", { className: "mt-1 space-y-1 text-xs text-fg" }, shownList, moreControls);
}

/**
The action the run took, with the reason it took it.

A reason code belongs to an action. When no action was executed there was
no reason either, and a step that recorded neither says so once rather
than inventing a policy name to fill the space.
*/
function spectatorActionReasonText(executedAction: string | null, reasonCode: string | null | undefined): string {
    if (executedAction === null) return NOT_RECORDED_LABEL;
    if (reasonCode === null || reasonCode === undefined) return executedAction;
    return executedAction + " (" + reasonCode + ")";
}

/**
The four cockpit panels: what the player planned, what it expected to
see, what it actually did, and what the screen offered.

Each panel reports what the step recorded. A step that recorded nothing
says "Not recorded" in every panel rather than a sentence about a racing
car the run never saw.
*/
function spectatorCockpitPanel({
    icon,
    title,
    content,
    labelClassName = ACCENT_PANEL_LABEL_CLASS
}: {
    readonly icon: Parameters<typeof Icon>[0]["name"];
    readonly title: string;
    readonly content: React.ReactNode;
    readonly labelClassName?: string;
}): React.JSX.Element {
    const label = React.createElement("p", { className: labelClassName }, React.createElement(Icon, { name: icon, size: 14 }), title);
    return React.createElement("div", { className: RAISED_PANEL_CLASS }, label, content);
}

function spectatorCockpitPanels(facts: TraceStepFacts | null, executedAction: string | null, phaseText: string | null): React.JSX.Element {
    const intention = React.createElement("p", { className: "mt-1 text-xs text-fg leading-relaxed" }, facts?.intention ?? NOT_RECORDED_LABEL);
    const predictedEffect = React.createElement(
        "p",
        { className: "mt-1 text-xs text-fg leading-relaxed" },
        facts?.predictedVisibleEffect ?? NOT_RECORDED_LABEL
    );
    const actionReason = React.createElement(
        "p",
        { className: "mt-1 font-mono text-xs font-medium text-fg" },
        spectatorActionReasonText(executedAction, facts?.reasonCode)
    );
    const controls = React.createElement(
        React.Fragment,
        null,
        React.createElement("p", { className: "mt-1 text-xs text-fg" }, "Phase: " + (phaseText ?? NOT_RECORDED_LABEL)),
        visibleControlsSummary(facts?.visibleControls ?? []),
        spectatorOfferSummary(facts)
    );

    return React.createElement(
        "div",
        { className: "grid gap-3 sm:grid-cols-2" },
        spectatorCockpitPanel({ icon: "target", title: "Planned Intention", content: intention }),
        spectatorCockpitPanel({ icon: "eye", title: "Predicted Visible Effect", content: predictedEffect }),
        spectatorCockpitPanel({
            icon: "bolt",
            title: "Executed Action & Tactical Reason",
            content: actionReason,
            labelClassName: "flex items-center gap-1.5 text-xs font-semibold text-fg-muted uppercase tracking-wider"
        }),
        spectatorCockpitPanel({
            icon: "gamepad",
            title: "Visible Controls & Phase",
            content: controls,
            labelClassName: "flex items-center gap-1.5 text-xs font-semibold text-fg-muted uppercase tracking-wider"
        })
    );
}

/**
The offer, as the cockpit states it.

The visible controls are everything the screen showed; the offer is what
the decision was made from. When the choice contract's bound left some of
the screen out of the question, the cockpit says so: without it, "it did
not choose that button" and "it was never asked about that button" look
the same to a reader. A step that records no offer says nothing.
*/
function spectatorOfferSummary(facts: TraceStepFacts | null): React.JSX.Element | null {
    const offered = facts?.offeredCandidates ?? null;
    const actionable = facts?.actionableControls ?? null;
    const notOffered = facts?.controlsNotOffered ?? null;
    if (offered === null || actionable === null || notOffered === null || notOffered === 0) {
        return null;
    }
    return React.createElement(
        "p",
        {
            className: `mt-1 ${MUTED_META_CLASS}`,
            "data-testid": "playtesting-offer-summary"
        },
        `Asked about ${String(offered)} of ${String(actionable)} actionable controls; ${String(notOffered)} were not offered.`
    );
}

/**
The telemetry strip: the run's own facts about itself.

A purse is a fact about a particular game. A game that records no
bankroll gets no purse tile: a default of "100 Gold" would be a number
the run never observed, sitting in a panel that says it is the game's.
*/
function spectatorTelemetryCard(title: string, content: React.ReactNode): React.JSX.Element {
    const label = React.createElement("p", { className: SECTION_LABEL_CLASS }, title);
    return React.createElement("div", { className: SURFACE_PANEL_CLASS }, label, content);
}

function spectatorTelemetryStrip(episode: PlaytestEpisode, executedAction: string | null, phaseText: string | null): React.JSX.Element {
    const policyText = policyLabel(episode.identity.policyId);
    const bankroll = episode.outcomeMetrics?.bankroll_gold ?? null;
    const ticks = episode.logicalTicks ?? episode.stepCount;
    const actionContent = React.createElement(
        "p",
        {
            className: "mt-1 wrap-anywhere font-mono text-xs font-medium text-accent",
            title: executedAction ?? NOT_RECORDED_LABEL
        },
        executedAction ?? NOT_RECORDED_LABEL
    );
    const policyContent = React.createElement(
        "p",
        {
            className: "mt-1 wrap-anywhere font-mono text-xs font-medium text-fg",
            title: policyText
        },
        policyText
    );
    const phaseContent = React.createElement(
        "p",
        {
            className: "mt-1 wrap-anywhere text-xs font-medium text-fg",
            title: phaseText ?? NOT_RECORDED_LABEL
        },
        phaseText ?? NOT_RECORDED_LABEL
    );
    const bankrollContent =
        bankroll === null
            ? null
            : React.createElement(
                  "p",
                  { className: "mt-1 flex items-center gap-1.5 font-mono text-xs font-semibold text-fg" },
                  React.createElement(Icon, { name: "coins", size: 14 }),
                  String(bankroll) + " Gold"
              );
    const executionContent = React.createElement(
        "p",
        { className: "mt-1 text-xs font-medium text-fg" },
        episode.simulationWallMs === null ? NOT_OBSERVED_VALUE : durationLabel(episode.simulationWallMs) + " (" + String(ticks) + " ticks)"
    );

    return React.createElement(
        "div",
        { className: "grid grid-cols-2 gap-3 sm:grid-cols-4" },
        spectatorTelemetryCard("Executed Action", actionContent),
        spectatorTelemetryCard("Decision Policy", policyContent),
        spectatorTelemetryCard("Game Phase", phaseContent),
        bankrollContent === null ? null : spectatorTelemetryCard("Purse / Bankroll", bankrollContent),
        spectatorTelemetryCard("Execution Duration", executionContent)
    );
}

interface SpectatorStageHeaderProperties {
    readonly episode: PlaytestEpisode;
    readonly traceScope: PlaytestingScope;
    readonly isNonTerminal: boolean;
    readonly isFollowingLive: boolean;
    readonly workspaceId?: string | null | undefined;
}

function spectatorStageHeader({
    episode,
    traceScope,
    isNonTerminal,
    isFollowingLive,
    workspaceId
}: SpectatorStageHeaderProperties): React.JSX.Element {
    const identityIcon = React.createElement(Icon, { name: "flag", size: 24, className: "text-accent" });
    const title = React.createElement("h3", { className: "text-base font-semibold text-fg" }, "Game Spectator Cockpit");
    const episodeSummary = React.createElement("p", { className: MUTED_BODY_CLASS }, episode.identity.scenarioId ?? "Visual Exploration");
    const identityText = React.createElement("div", null, title, episodeSummary);
    const identity = React.createElement("div", { className: "flex items-center gap-3" }, identityIcon, identityText);

    const modeIcon = React.createElement(Icon, {
        name: episode.executionProvenance.mode === "adapter-accelerated" ? "bolt" : "globe",
        size: 14
    });
    const modeLabel = episode.executionProvenance.mode === "adapter-accelerated" ? "Fast Engine Simulation" : "Autonomous Visual AI Player";
    const modeBadge = React.createElement(
        "span",
        { className: "inline-flex items-center gap-1.5 rounded-full bg-accent/15 px-3 py-1 text-xs font-semibold text-accent" },
        modeIcon,
        modeLabel
    );
    const liveWatch = React.createElement(PlaytestingSessionLiveWatch, { isLive: isNonTerminal });
    const liveControl = isFollowingLive
        ? React.createElement(
              "span",
              {
                  className: "rounded-full bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent",
                  "data-testid": "follow-live-active"
              },
              "● Following live"
          )
        : React.createElement(
              NavigationLink,
              {
                  href: playtestingEpisodeHref(traceScope, episode.episodeId, null),
                  className:
                      "rounded-full border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-fg hover:bg-surface-raised transition",
                  dataAttributes: { "data-testid": "jump-to-live" }
              },
              "Follow live →"
          );
    const analystButton = React.createElement(PlaytestingSpectatorAnalystButton, {
        workspaceId: workspaceId ?? null,
        episodeId: episode.episodeId,
        scope: traceScope
    });
    const controls = React.createElement("div", { className: "flex flex-wrap items-center gap-2" }, modeBadge, liveWatch, liveControl, analystButton);
    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4" },
        identity,
        controls
    );
}

function spectatorFrameHud(currentStep: number, phaseText: string | null, executedAction: string | null): React.JSX.Element {
    const stepDot = React.createElement("span", { className: "text-accent" }, "●");
    const stepText = "STEP " + String(currentStep) + " · " + (phaseText ?? NOT_RECORDED_LABEL);
    const stepBadge = React.createElement(
        "div",
        { className: "flex items-center gap-2 rounded-md bg-black/75 px-2.5 py-1 text-xs font-mono font-medium text-fg backdrop-blur-sm" },
        stepDot,
        stepText
    );
    const actionBadge = React.createElement(
        "div",
        { className: "rounded-md bg-black/75 px-2.5 py-1 text-xs font-mono font-medium text-accent backdrop-blur-sm" },
        executedAction === null ? "NO ACTION RECORDED" : "ACTION: " + executedAction
    );
    return React.createElement(
        "div",
        { className: "absolute top-3 inset-x-3 flex items-center justify-between pointer-events-none" },
        stepBadge,
        actionBadge
    );
}

function spectatorIntentionBanner(intention: string | null): React.JSX.Element | null {
    if (!intention) return null;
    const label = React.createElement("p", { className: "text-xs font-semibold uppercase tracking-wider text-accent" }, "AI Player Intention");
    const text = React.createElement("p", { className: "mt-0.5 text-sm font-medium text-fg drop-shadow" }, intention);
    return React.createElement(
        "div",
        { className: "absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent p-4 text-fg" },
        label,
        text
    );
}

function spectatorFrame(
    episode: PlaytestEpisode,
    workspaceId: string | null | undefined,
    currentStep: number,
    frameId: string | null,
    phaseText: string | null,
    executedAction: string | null,
    intention: string | null
): React.JSX.Element | null {
    if (frameId === null) return null;
    const imageSource = `/api/playtesting/episodes/${encodeURIComponent(episode.episodeId)}/media/${encodeURIComponent(frameId)}?workspaceId=${encodeURIComponent(workspaceId ?? episode.identity.workspaceId)}`;
    const image = React.createElement("img", {
        src: imageSource,
        alt: `Captured live visual frame at step ${String(currentStep)}`,
        loading: "eager",
        decoding: "async",
        className: "h-full w-full object-contain"
    });
    const hud = spectatorFrameHud(currentStep, phaseText, executedAction);
    const intentionBanner = spectatorIntentionBanner(intention);
    return React.createElement(
        "div",
        {
            className:
                "relative aspect-video max-h-125 w-full overflow-hidden rounded-xl border border-border bg-black flex items-center justify-center shadow-inner",
            "data-testid": "spectator-game-screen"
        },
        image,
        hud,
        intentionBanner
    );
}

type SpectatorStepIconName = React.ComponentProps<typeof Icon>["name"];

function spectatorStepButton(
    target: number | null,
    isDisabled: boolean,
    label: string,
    controls: { readonly icon: SpectatorStepIconName; readonly isIconBeforeLabel: boolean },
    scope: PlaytestingScope,
    episodeId: string
): React.JSX.Element {
    const iconElement = React.createElement(Icon, { name: controls.icon, size: 12 });
    const inner = controls.isIconBeforeLabel
        ? React.createElement("span", { className: STEP_BUTTON_INNER_CLASS }, iconElement, label)
        : React.createElement("span", { className: STEP_BUTTON_INNER_CLASS }, label, iconElement);
    if (isDisabled || target === null) {
        return React.createElement("span", { className: DISABLED_STEP_BUTTON_CLASS, "aria-disabled": "true" }, inner);
    }
    return React.createElement(NavigationLink, {
        href: playtestingEpisodeHref(scope, episodeId, target),
        className: STEP_BUTTON_CLASS,
        children: inner
    });
}

function spectatorScrubberNavigation(
    scope: PlaytestingScope,
    episodeId: string,
    currentStep: number,
    firstStep: number,
    lastStep: number,
    previousStep: number | null,
    nextStep: number | null
): React.JSX.Element {
    const first = spectatorStepButton(
        firstStep,
        currentStep === firstStep,
        "Step 0",
        { icon: "chevronsLeft", isIconBeforeLabel: true },
        scope,
        episodeId
    );
    const previous = spectatorStepButton(
        previousStep,
        previousStep === null,
        "Prev Step",
        { icon: "chevronLeft", isIconBeforeLabel: true },
        scope,
        episodeId
    );
    const beginningControls = React.createElement("div", { className: "flex items-center gap-1.5" }, first, previous);
    const current = React.createElement(
        "span",
        { className: "rounded-md bg-surface-raised px-3 py-1 font-mono text-xs font-semibold text-fg" },
        "Step " + String(currentStep)
    );
    const next = spectatorStepButton(nextStep, nextStep === null, "Next Step", { icon: "chevronRight", isIconBeforeLabel: false }, scope, episodeId);
    const last = spectatorStepButton(
        lastStep,
        currentStep === lastStep,
        "Last Step",
        { icon: "chevronsRight", isIconBeforeLabel: false },
        scope,
        episodeId
    );
    const endControls = React.createElement("div", { className: "flex items-center gap-1.5" }, next, last);
    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-2 pt-1" },
        beginningControls,
        current,
        endControls
    );
}

function spectatorScrubber(
    scope: PlaytestingScope,
    episodeId: string,
    currentStep: number,
    firstStep: number,
    lastStep: number,
    previousStep: number | null,
    nextStep: number | null,
    progressPct: number
): React.JSX.Element {
    const title = React.createElement("span", { className: `${SECTION_LABEL_CLASS} font-semibold` }, "Interactive Step Scrubber");
    const stepProgress = React.createElement(
        "span",
        { className: "font-mono text-xs font-medium text-accent" },
        "Step " + String(currentStep) + " of " + String(lastStep) + " (" + String(progressPct) + "%)"
    );
    const summary = React.createElement("div", { className: "flex flex-wrap items-center justify-between gap-2" }, title, stepProgress);
    const progressFill = React.createElement("div", {
        className: "h-full bg-accent transition-all duration-150",
        style: { width: `${progressPct}%` }
    });
    const progressBar = React.createElement("div", { className: "h-1.5 w-full overflow-hidden rounded-full bg-border" }, progressFill);
    const navigation = spectatorScrubberNavigation(scope, episodeId, currentStep, firstStep, lastStep, previousStep, nextStep);
    return React.createElement(
        "div",
        { className: "rounded-lg border border-border bg-surface p-3.5 space-y-2.5", "data-testid": "spectator-step-scrubber" },
        summary,
        progressBar,
        navigation
    );
}

function spectatorVisibleWarnings(facts: TraceStepFacts | null): React.JSX.Element | null {
    const warnings = facts?.visibleWarnings ?? [];
    if (warnings.length === 0) return null;
    const icon = React.createElement(Icon, { name: "alertTriangle", size: 14, className: "text-warning shrink-0" });
    return React.createElement(
        "div",
        { className: "flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning" },
        icon,
        "Observed warnings: " + warnings.join(", ")
    );
}

function spectatorIntentionCallout(
    episode: PlaytestEpisode,
    currentFacts: TraceStepFacts | null,
    executedAction: string | null,
    phaseText: string | null
): React.JSX.Element {
    const titleIcon = React.createElement(Icon, { name: "brain", size: 18 });
    const title = React.createElement("h4", { className: "text-sm font-semibold text-fg" }, "AI Player Tactical Intention & Prediction");
    const titleGroup = React.createElement("div", { className: "flex items-center gap-2" }, titleIcon, title);
    const policy = React.createElement("span", { className: MONO_META_CLASS }, "Policy: " + policyLabel(episode.identity.policyId));
    const header = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5" },
        titleGroup,
        policy
    );
    const panels = spectatorCockpitPanels(currentFacts, executedAction, phaseText);
    const warnings = spectatorVisibleWarnings(currentFacts);
    return React.createElement(
        "div",
        { className: "grid gap-3 rounded-xl border border-accent bg-surface p-4 shadow-sm", "data-testid": "ai-intention-callout" },
        header,
        panels,
        warnings
    );
}

function visualGameSpectatorStage(
    episode: PlaytestEpisode,
    traceScope: PlaytestingScope,
    decoded: DecodedTraceWindow | null,
    workspaceId?: string | null
): React.JSX.Element {
    const isNonTerminal = episode.status === "assigned" || episode.status === "started";
    const totalSteps = episode.stepCount;
    const lastFrame = episode.frames.length > 0 ? episode.frames.at(-1) : undefined;
    const latestStep = spectatorLatestStep(totalSteps, lastFrame);
    const isFollowingLive = traceScope.step === null || traceScope.step === latestStep;
    const currentStep = traceScope.step ?? latestStep;
    const currentFacts = decoded?.factsByStep.get(currentStep) ?? null;
    const executedAction = currentFacts?.actionId ?? null;
    const phaseText = currentFacts?.visiblePhase ?? currentFacts?.phase ?? null;
    const indexedFrame = episode.frames[currentStep];
    const matchingFrame =
        indexedFrame !== undefined && (indexedFrame.step === currentStep || indexedFrame.frameIndex === currentStep)
            ? indexedFrame
            : episode.frames.find((frame) => frame.step === currentStep || frame.frameIndex === currentStep);
    const frameId = currentFacts?.frameId ?? matchingFrame?.id ?? indexedFrame?.id ?? null;
    const availableSteps = spectatorAvailableSteps(decoded, totalSteps);
    const firstStep = availableSteps[0] ?? 0;
    const lastStep = availableSteps.at(-1) ?? 0;
    const previousStep = availableSteps.findLast((step) => step < currentStep) ?? null;
    const nextStep = availableSteps.find((step) => step > currentStep) ?? null;
    const progressPct = lastStep > 0 ? Math.round((currentStep / lastStep) * 100) : 100;

    const header = spectatorStageHeader({
        episode,
        traceScope,
        isNonTerminal,
        isFollowingLive,
        workspaceId
    });
    const frame = spectatorFrame(episode, workspaceId, currentStep, frameId, phaseText, executedAction, currentFacts?.intention ?? null);
    const scrubber = spectatorScrubber(traceScope, episode.episodeId, currentStep, firstStep, lastStep, previousStep, nextStep, progressPct);
    const callout = spectatorIntentionCallout(episode, currentFacts, executedAction, phaseText);
    const telemetry = spectatorTelemetryStrip(episode, executedAction, phaseText);
    return React.createElement(
        "section",
        {
            className: "rounded-xl border border-border bg-surface-raised p-5 shadow-sm space-y-4",
            "aria-label": "Game Spectator & Telemetry Stage",
            "data-testid": "visual-spectator-stage"
        },
        header,
        frame,
        scrubber,
        callout,
        telemetry
    );
}

type ReviewEvidenceReference = Readonly<{
    kind: string;
    id: string;
    step?: number | null;
}>;

function reviewEvidenceLinks(
    references: readonly ReviewEvidenceReference[],
    scope: PlaytestingScope,
    episodeId: string,
    evidenceKind: "analyst" | "discovery" | null
): React.JSX.Element | null {
    if (references.length === 0) return null;
    const links = references.map((reference, index) => {
        const step = typeof reference.step === "number" ? reference.step : null;
        const href = playtestingEpisodeHref(scope, episodeId, step);
        const label = reference.kind + (step === null ? " · " + reference.id : " · step " + String(step));
        const dataAttributes =
            evidenceKind === null
                ? undefined
                : evidenceKind === "analyst"
                  ? {
                        "data-analyst-evidence": reference.kind,
                        "data-analyst-evidence-id": reference.id
                    }
                  : {
                        "data-discovery-evidence": reference.kind,
                        "data-discovery-evidence-id": reference.id
                    };
        return React.createElement(
            NavigationLink,
            {
                key: reference.kind + ":" + reference.id + ":" + String(index),
                href,
                className: EVIDENCE_LINK_CLASS,
                ...(dataAttributes && { dataAttributes })
            },
            label
        );
    });
    return React.createElement("div", { className: "flex flex-wrap gap-x-3 gap-y-1" }, ...links);
}

function persistedHypothesisCard(
    kind: string,
    claim: PlaytestReviewClaim,
    index: number,
    scope: PlaytestingScope,
    episodeId: string
): React.JSX.Element {
    const kindLabel = React.createElement("p", { className: META_LABEL_CLASS }, kind);
    const claimText = React.createElement("p", { className: "text-sm text-fg" }, claim.text);
    const evidence = reviewEvidenceLinks(claim.evidenceRefs, scope, episodeId, "analyst");
    return React.createElement(
        "article",
        {
            key: kind + ":" + String(index),
            className: "rounded-lg border border-border bg-surface p-3 space-y-2"
        },
        kindLabel,
        claimText,
        evidence
    );
}

function discoveryClaimCard(
    section: string,
    claim: PlaytestDiscoverySessionReview["observations"][number],
    index: number,
    scope: PlaytestingScope,
    episodeId: string
): React.JSX.Element {
    const label = React.createElement("p", { className: META_LABEL_CLASS }, section + " · " + claim.status);
    const claimText = React.createElement("p", { className: "text-sm text-fg" }, claim.text);
    const evidence = reviewEvidenceLinks(claim.evidenceRefs, scope, episodeId, "discovery");
    return React.createElement(
        "article",
        {
            key: section + ":" + String(index),
            className: "rounded-lg border border-border bg-surface p-3 space-y-2"
        },
        label,
        claimText,
        evidence
    );
}

function persistedExperimentRow(experiment: PlaytestSessionReview["experiments"][number], index: number): React.JSX.Element {
    return React.createElement(
        "li",
        { key: "experiment:" + String(index), className: "text-xs text-fg-secondary" },
        experiment.hypothesis + " · Falsifier: " + experiment.falsifier
    );
}

function discoveryExperimentRow(
    experiment: PlaytestDiscoverySessionReview["experiments"][number],
    index: number,
    scope: PlaytestingScope,
    episodeId: string
): React.JSX.Element {
    const summary = React.createElement("p", null, experiment.hypothesis + " · Falsifier: " + experiment.falsifier);
    const evidence = reviewEvidenceLinks(experiment.evidenceRefs, scope, episodeId, null);
    return React.createElement("li", { key: "experiment:" + String(index), className: "space-y-1" }, summary, evidence);
}

function aiGameplayCriticScorecard(
    episode: PlaytestEpisode,
    review: PlaytestSessionReview | null,
    scope: PlaytestingScope
): React.JSX.Element | null {
    if (review === null && episode.executionProvenance.mode === "autonomous-visual") {
        return null;
    }
    const claims = review
        ? [
              ...review.observations.map((claim) => ({ kind: "Observation", claim })),
              ...review.interpretations.map((claim) => ({ kind: "Interpretation", claim }))
          ]
        : [];
    const titleIcon = React.createElement(Icon, { name: "brain", size: 20 });
    const title = React.createElement("h3", { className: "text-sm font-semibold text-fg" }, "Persisted Analyst Hypotheses");
    const titleGroup = React.createElement("div", { className: "flex items-center gap-2.5" }, titleIcon, title);
    const status = React.createElement(
        "span",
        { className: "rounded bg-surface px-2.5 py-0.5 text-xs font-medium text-fg-muted" },
        review ? "Status: " + review.status : "No persisted review"
    );
    const header = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3" },
        titleGroup,
        status
    );
    const cards = claims.map(({ kind, claim }, index) => persistedHypothesisCard(kind, claim, index, scope, episode.episodeId));
    const claimList =
        cards.length > 0
            ? React.createElement("div", { className: "grid gap-3", "data-testid": "analyst-hypotheses-list" }, ...cards)
            : React.createElement(
                  "div",
                  { className: "rounded-lg border border-border bg-surface/50 p-4 text-xs text-fg-muted" },
                  "No persisted analyst hypotheses recorded for this session."
              );
    const experiments = review?.experiments ?? [];
    const experimentRows = experiments.map(persistedExperimentRow);
    const followUpSummary = React.createElement("summary", { className: "cursor-pointer text-xs font-semibold text-fg" }, "Follow-up experiments");
    const followUpList = React.createElement("ul", { className: "mt-2 space-y-2" }, ...experimentRows);
    const followUps =
        experiments.length === 0
            ? null
            : React.createElement("details", { className: "rounded-lg border border-border p-3" }, followUpSummary, followUpList);
    return React.createElement(
        "section",
        {
            className: "rounded-xl border border-border bg-surface-raised p-5 shadow-sm space-y-4",
            "aria-label": "Persisted Analyst Hypotheses"
        },
        header,
        claimList,
        followUps
    );
}

function discoveryAnalystReview(review: PlaytestDiscoverySessionReview | null, scope: PlaytestingScope): React.JSX.Element | null {
    if (review === null) return null;
    const claims = [
        ...review.observations.map((claim) => ({ section: "Observation", claim })),
        ...review.interpretations.map((claim) => ({ section: "Interpretation", claim })),
        ...review.alternativeExplanations.map((claim) => ({ section: "Alternative explanation", claim }))
    ];
    const title = React.createElement("h3", { className: "text-sm font-semibold text-fg" }, "Visual Discovery Review");
    const subtitle = React.createElement("p", { className: MUTED_META_CLASS }, "Unscored analyst hypotheses from the selected visual evidence.");
    const titleBlock = React.createElement("div", null, title, subtitle);
    const status = React.createElement(
        "span",
        {
            className: "rounded bg-surface px-2.5 py-0.5 text-xs font-medium text-fg-muted",
            "data-discovery-review-status": review.status
        },
        "Unscored · " + review.status
    );
    const header = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3" },
        titleBlock,
        status
    );
    const summary = React.createElement("p", { className: MUTED_BODY_CLASS }, review.chronologicalSummary);
    const cards = claims.map(({ section, claim }, index) => discoveryClaimCard(section, claim, index, scope, review.episodeId));
    const claimList =
        cards.length > 0
            ? React.createElement("div", { className: "grid gap-3", "data-testid": "discovery-review-claims" }, ...cards)
            : React.createElement("p", { className: MUTED_META_CLASS }, "No observation or interpretation claims were persisted.");
    const experimentRows = review.experiments.map((experiment, index) => discoveryExperimentRow(experiment, index, scope, review.episodeId));
    const followUpSummary = React.createElement("summary", { className: "cursor-pointer text-xs font-semibold text-fg" }, "Suggested follow-ups");
    const followUpList = React.createElement("ul", { className: "mt-2 list-disc space-y-1 pl-5 text-xs text-fg-secondary" }, ...experimentRows);
    const followUps =
        experimentRows.length === 0
            ? null
            : React.createElement("details", { className: "rounded-lg border border-border p-3" }, followUpSummary, followUpList);
    return React.createElement(
        "section",
        {
            className: "rounded-xl border border-border bg-surface-raised p-5 shadow-sm space-y-4",
            "data-testid": "discovery-analyst-review"
        },
        header,
        summary,
        claimList,
        followUps
    );
}

function visualDebriefFact(label: string, value: React.ReactNode): React.JSX.Element {
    return React.createElement(DetailValue, {
        label,
        valueClassName: "mt-1 break-words text-sm text-fg-secondary",
        dataAttributes: { "data-debrief-fact": label },
        children: value
    });
}

function playerDebriefEvidenceLink(
    episode: PlaytestEpisode,
    workspaceId: string,
    scope: PlaytestingScope,
    reference: PlaytestPlayerEvidenceReference
): React.JSX.Element {
    const frame = episode.frames.find(
        (item) => item.kind === "frame" && item.id === reference.id && item.step === reference.step && item.frameIndex === reference.frameIndex
    );
    if (!frame) {
        return React.createElement("span", { key: reference.id }, `Unresolved stored frame ${reference.id} · step ${reference.step}`);
    }
    const mediaHref = `/api/playtesting/episodes/${encodeURIComponent(episode.episodeId)}/media/${encodeURIComponent(frame.id)}?workspaceId=${encodeURIComponent(workspaceId)}`;
    return React.createElement(
        "span",
        { key: reference.id, className: "flex flex-wrap gap-2" },
        React.createElement(NavigationLink, { href: mediaHref, className: EVIDENCE_LINK_CLASS }, `Open frame ${reference.frameIndex + 1}`),
        React.createElement(
            NavigationLink,
            {
                href: playtestingEpisodeHref(scope, episode.episodeId, reference.step),
                className: EVIDENCE_LINK_CLASS
            },
            `Open trace step ${reference.step}`
        )
    );
}

function joinPlayerReportItems(values: readonly string[], emptyMessage: string): string {
    return values.length === 0 ? emptyMessage : values.join(" · ");
}

function completePlayerReportContent(
    episode: PlaytestEpisode,
    workspaceId: string,
    scope: PlaytestingScope,
    report: Extract<PlaytestEpisode["playerDebrief"], { readonly status: "complete" }>
): React.JSX.Element {
    const focus = report.focusInterpretation;
    const inScope = joinPlayerReportItems(focus.inScope, "No in-scope items were authored.");
    const forbiddenScope = joinPlayerReportItems(focus.forbiddenScope, "No forbidden scope was authored.");
    const stopCriteria = joinPlayerReportItems(focus.stopCriteria, "No stop criteria were authored.");
    const reportSource = `${report.source.modelId} · ${policyLabel(report.source.policyId)} policy v${report.source.policyVersion} · model version ${report.source.modelVersion ?? "not reported"}`;
    const assessment = `${policyLabel(report.source.policyId)} self-report; not a verified game outcome.`;
    const evidence = focus.evidence.map((reference) => playerDebriefEvidenceLink(episode, workspaceId, scope, reference));
    const facts = [
        visualDebriefFact("Player-authored summary", report.summary),
        visualDebriefFact("Focus supplied to player", focus.requestedFocus ?? "No operator focus was requested."),
        visualDebriefFact("Interpreted objective", focus.objective ?? "No objective interpretation was authored."),
        visualDebriefFact("In scope", inScope),
        visualDebriefFact("Forbidden scope", forbiddenScope),
        visualDebriefFact("Stop criteria", stopCriteria),
        visualDebriefFact("Player self-reported outcome", focus.outcome),
        visualDebriefFact("Report source", reportSource),
        visualDebriefFact("Assessment status", assessment),
        visualDebriefFact("Player-reported evidence", evidence)
    ];
    return React.createElement(React.Fragment, null, ...facts);
}

function partialPlayerReportContent(
    episode: PlaytestEpisode,
    workspaceId: string,
    scope: PlaytestingScope,
    report: Extract<PlaytestEpisode["playerDebrief"], { readonly status: "partial" }>
): React.JSX.Element {
    const reportSource = `${report.source.modelId} · ${report.source.policyId} policy v${report.source.policyVersion} · model version ${report.source.modelVersion ?? "not reported"}`;
    const evidence = playerDebriefEvidenceLink(episode, workspaceId, scope, report.checkpoint.evidence);
    const facts = [
        visualDebriefFact("Partial player report", report.reason),
        visualDebriefFact("Player-authored intention", report.checkpoint.intention),
        visualDebriefFact("Player-authored predicted visible effect", report.checkpoint.predictedVisibleEffect),
        visualDebriefFact("Report source", reportSource),
        visualDebriefFact("Assessment status", "Player checkpoint; predicted effect is not a verified game outcome."),
        visualDebriefFact("Checkpoint evidence", evidence)
    ];
    return React.createElement(React.Fragment, null, ...facts);
}

function playerDebriefStatusMessage(report: PlaytestEpisode["playerDebrief"]): React.JSX.Element {
    let message: string;
    switch (report.status) {
        case "absent": {
            message = "No player debrief was persisted for this episode.";
            break;
        }
        case "pending": {
            message = "Player debrief is pending while the episode is in progress.";
            break;
        }
        case "not-applicable": {
            message = "Player debrief is not applicable to this non-reflective policy.";
            break;
        }
        case "unavailable": {
            message = `Player debrief is unavailable: ${report.reason}.`;
            break;
        }
        case "partial":
        case "complete": {
            message = "";
            break;
        }
    }
    return React.createElement("p", { className: MUTED_BODY_CLASS }, message);
}

function playerDebriefContent(episode: PlaytestEpisode, workspaceId: string, scope: PlaytestingScope): React.JSX.Element {
    const report = episode.playerDebrief;
    if (report.status === "complete") {
        return completePlayerReportContent(episode, workspaceId, scope, report);
    }
    if (report.status === "partial") {
        return partialPlayerReportContent(episode, workspaceId, scope, report);
    }
    return playerDebriefStatusMessage(report);
}

function visualSessionContextFacts(
    episode: PlaytestEpisode,
    visualAssignment: ControlApiPlaytestingEpisodeDetailResponse["visualAssignment"]
): readonly React.ReactNode[] {
    const visualSource = episode.executionProvenance.source;
    const browserBuildIdentity =
        visualSource.kind === "URL-only" && visualSource.artifactFingerprint === null && episode.identity.buildSha === null
            ? `${NOT_OBSERVED_LABEL}. No verified browser-build fingerprint is bound to this URL-only target.`
            : (visualSource.artifactFingerprint ?? episode.identity.buildSha ?? `${NOT_OBSERVED_LABEL}.`);
    const assignmentFocus =
        visualAssignment === null
            ? "Visual assignment context is unavailable."
            : (visualAssignment.areasOfFocus ?? "No operator focus was requested.");
    const frozenTarget =
        visualAssignment === null
            ? "Visual assignment context is unavailable."
            : `${visualAssignment.targetId} · approval ${visualAssignment.targetApprovalId} · revision ${String(visualAssignment.targetRevision)} · ${visualAssignment.targetOrigin}`;
    const recordedSession = `${String(episode.stepCount)} steps · ${episode.status} · termination ${episode.termination.reason}${episode.termination.step === null ? "" : ` at step ${String(episode.termination.step)}`}`;
    return [
        visualDebriefFact("Recorded assignment focus", assignmentFocus),
        visualDebriefFact("Frozen target", frozenTarget),
        visualDebriefFact("Browser build identity", browserBuildIdentity),
        visualDebriefFact("Recorded session", recordedSession),
        visualDebriefFact("Game outcome", "Not independently verified. This visual-only session has no game-owned terminal outcome.")
    ];
}

function playerDebriefPanel(
    episode: PlaytestEpisode,
    visualAssignment: ControlApiPlaytestingEpisodeDetailResponse["visualAssignment"],
    workspaceId: string,
    scope: PlaytestingScope
): React.JSX.Element | null {
    const report = episode.playerDebrief;
    const isVisual = episode.executionProvenance.mode === "autonomous-visual";
    if (!isVisual && report.status !== "not-applicable" && report.status !== "absent") return null;
    const contextFacts = isVisual ? visualSessionContextFacts(episode, visualAssignment) : [];
    const authorFact =
        report.status === "complete" || report.status === "partial" ? visualDebriefFact("Report author", report.source.authorRole) : null;
    const title = heading("player-debrief-heading", "Player debrief");
    const description = React.createElement(
        "p",
        { className: MUTED_BODY_CLASS },
        "Player-authored self-report is separate from verified game outcomes and analyst hypotheses. Target/build identity below is recorded context, not report content."
    );
    const context = React.createElement("dl", { className: "mt-3 grid gap-3 sm:grid-cols-2" }, ...contextFacts);
    const statusFact = visualDebriefFact("Report status", playerDebriefStatusLabel(report.status));
    const reportContent = playerDebriefContent(episode, workspaceId, scope);
    const statusDetails = React.createElement(
        "div",
        { className: "mt-3 space-y-2", "data-player-debrief-status": report.status },
        statusFact,
        authorFact,
        reportContent
    );
    return React.createElement(
        "section",
        {
            className: LIST_PANEL_CLASS,
            "aria-labelledby": "player-debrief-heading",
            "data-testid": isVisual ? "visual-player-debrief" : "player-debrief"
        },
        title,
        description,
        context,
        statusDetails
    );
}

function playtestingSessionNavigation(episode: PlaytestEpisode, scope: PlaytestingScope): React.JSX.Element {
    const backHref = playtestingInspectorBackHref(scope);
    const backLabel = scope.returnFindingId ? "← Back to findings" : "← Back to sessions";
    const backLink = React.createElement(
        NavigationLink,
        {
            href: backHref,
            className: `text-sm ${ACTION_LINK_CLASS}`,
            dataAttributes: { "data-playtesting-back": "true" }
        },
        backLabel
    );
    const analyzeHref = playtestingAnalyzeEpisodeHref(scope, episode.episodeId);
    const analyzeLink = React.createElement(
        NavigationLink,
        {
            href: analyzeHref,
            className: `text-sm font-medium ${ACTION_LINK_CLASS}`,
            dataAttributes: { "data-playtesting-analyze-session": episode.episodeId }
        },
        "Analyze this session"
    );
    return React.createElement("div", { className: "flex flex-wrap items-center justify-between gap-3" }, backLink, analyzeLink);
}

function playtestingSessionHeader(episode: PlaytestEpisode, scope: PlaytestingScope, decoded: DecodedTraceWindow | null): React.JSX.Element {
    const title = React.createElement("h2", { className: `${MONO_ID_CLASS} break-all`, "data-episode-title": episode.episodeId }, episode.episodeId);
    const executionSummary =
        `${executionModeLabel(episode.executionProvenance.mode)} · ${executionSourceSummary(episode.executionProvenance)}` +
        (episode.executionProvenance.mode === "adapter-accelerated" ? ` · engine ${episode.identity.gameBuild ?? "Build unknown"}` : "");
    const summary = React.createElement("p", { className: MUTED_BODY_CLASS }, executionSummary);
    const outcomeBadge = gameOutcomeBadge(episode.outcome);
    const executionBadge = executionStatusBadge(episode.status, episode.termination.reason);
    const replayBadge = replayStatusBadge(episode.replayStatus);
    const completeness = completenessBadge(episode.completeness);
    const statusGrid = React.createElement(
        DetailGrid,
        {
            columns: 4,
            className: "mt-3 border-y border-border py-3",
            label: "Independent session status dimensions"
        },
        statusTile("Game outcome", "game-outcome", outcomeBadge),
        statusTile("Execution status", "execution-status", executionBadge),
        statusTile("Replay integrity", "replay-integrity", replayBadge),
        statusTile("Evidence completeness", "evidence-completeness", completeness)
    );
    const dimensionsNote = React.createElement(
        "p",
        { className: MUTED_BODY_CLASS },
        "These four dimensions are recorded independently. A game outcome is not an execution status, and neither one implies evidence completeness."
    );
    const statuses = recordedStatusValues(episode);
    const truncation = truncationExplanation(episode, scope);
    const refusal = refusalExplanation(episode, scope);
    const runtimeFailure = runtimeFailureExplanation(episode, scope, decoded);
    const missingReasons =
        episode.missingReasons.length === 0
            ? null
            : React.createElement(
                  "p",
                  { className: MUTED_META_CLASS },
                  `Recorded missing reasons: ${episode.missingReasons.map(missingReasonLabel).join(", ")}`
              );
    return React.createElement(
        "header",
        { className: "flex flex-col gap-2" },
        title,
        summary,
        statusGrid,
        dimensionsNote,
        statuses,
        truncation,
        refusal,
        runtimeFailure,
        missingReasons
    );
}

function playtestingSessionMeasurements(episode: PlaytestEpisode): React.JSX.Element {
    const simulationDuration = durationLabel(episode.simulationWallMs);
    const inferenceDuration = durationLabel(episode.policyInferenceMs);
    const nativeDuration = durationLabel(episode.nativeDurationMs);
    return React.createElement(
        DetailGrid,
        {
            columns: 4,
            className: "rounded-lg border border-border py-3",
            label: "Recorded execution measurements"
        },
        compactStat("Steps", episode.stepCount),
        compactStat("Simulation", simulationDuration),
        compactStat("Policy inference", inferenceDuration),
        compactStat("Native duration", nativeDuration)
    );
}

function episodeMetricsPanel(episode: PlaytestEpisode): React.JSX.Element {
    const title = heading("episode-metrics-heading", "Deterministic metrics");
    const table = metricTable(episode);
    return React.createElement("section", null, title, table);
}

function recordedTraceWindowPanel(
    detail: ControlApiPlaytestingEpisodeDetailResponse,
    scope: PlaytestingScope,
    decoded: DecodedTraceWindow | null,
    windowUnavailable?: string | undefined
): React.JSX.Element {
    const window = decoded?.window ?? null;
    const title = heading("episode-trace-heading", "Recorded trace window");
    const artifact = detail.record.trace
        ? React.createElement("p", { className: MUTED_META_CLASS }, `Artifact ${detail.record.trace.id} · requested step ${scope.step ?? 0}`)
        : null;
    const sourceDigest = window ? React.createElement("span", { className: "break-all" }, window.sourceSha256) : null;
    const contentDigest = window ? React.createElement("span", { className: "break-all" }, window.contentSha256) : null;
    const integrity = window
        ? React.createElement(
              "p",
              { className: MUTED_META_CLASS },
              "Integrity verified · Source SHA-256 ",
              sourceDigest,
              " · Selected content SHA-256 ",
              contentDigest,
              ` · ${window.lineCount} lines · ${window.bytes} bytes`
          )
        : null;
    const steps = episodeSteps(detail, scope, decoded, windowUnavailable);
    return React.createElement("section", { className: LIST_PANEL_CLASS }, title, artifact, integrity, steps);
}

type PlaytestHighlightClip = NonNullable<PlaytestEpisode["highlightClips"]>[number];

function highlightClipCard(episode: PlaytestEpisode, workspaceId: string, scope: PlaytestingScope, clip: PlaytestHighlightClip): React.JSX.Element {
    const source = `/api/playtesting/episodes/${encodeURIComponent(episode.episodeId)}/media/${encodeURIComponent(clip.id)}?workspaceId=${encodeURIComponent(workspaceId)}`;
    const stepHref = playtestingEpisodeHref(scope, episode.episodeId, clip.startStep);
    const image = React.createElement("img", {
        src: source,
        alt: `${clip.title} (steps ${clip.startStep}–${clip.endStep})`,
        loading: "lazy",
        decoding: "async",
        className: "max-h-96 w-full rounded object-contain",
        "data-playtest-highlight-img": clip.id
    });
    const title = React.createElement("span", { className: "text-sm font-medium text-fg" }, clip.title);
    const status = React.createElement(StatusBadge, {
        status: clip.reason === "anomaly-or-termination" ? "unavailable" : "not-observed",
        label: clip.reason.replaceAll("-", " ")
    });
    const titleLine = React.createElement("div", { className: "flex flex-wrap items-center justify-between gap-2" }, title, status);
    const durationSeconds = (clip.durationMs / 1000).toFixed(1);
    const summary = React.createElement("span", null, `Steps ${clip.startStep}–${clip.endStep} · ${clip.frameCount} frames · ${durationSeconds}s`);
    const inspectLink = React.createElement(NavigationLink, { href: stepHref, className: ACTION_LINK_CLASS }, `Inspect step ${clip.startStep}`);
    const metadata = React.createElement(
        "div",
        { className: `flex flex-wrap items-center justify-between gap-2 ${MUTED_META_CLASS}` },
        summary,
        inspectLink
    );
    const caption = React.createElement("figcaption", { className: "flex flex-col gap-1" }, titleLine, metadata);
    const figure = React.createElement("figure", { className: "flex flex-col gap-2" }, image, caption);
    return React.createElement(
        "li",
        {
            key: clip.id,
            className: "rounded border border-border bg-surface-raised p-3",
            "data-playtest-highlight-clip": clip.id
        },
        figure
    );
}

function highlightClipsPanel(episode: PlaytestEpisode, workspaceId: string, scope: PlaytestingScope): React.JSX.Element | null {
    const clips = episode.highlightClips;
    if (!clips || clips.length === 0) return null;
    const title = heading("episode-highlights-heading", "Highlight GIFs");
    const summary = React.createElement(
        "p",
        { className: MUTED_META_CLASS },
        `${clips.length} animated highlight clip${clips.length === 1 ? "" : "s"} recorded from episode frames.`
    );
    const cards = clips.map((clip) => highlightClipCard(episode, workspaceId, scope, clip));
    const list = React.createElement("ul", { className: "mt-3 grid gap-4 sm:grid-cols-2", "aria-label": "Recorded highlight GIFs" }, ...cards);
    return React.createElement(
        "section",
        {
            className: LIST_PANEL_CLASS,
            "aria-labelledby": "episode-highlights-heading",
            "data-playtest-highlights": "true"
        },
        title,
        summary,
        list
    );
}

function recordedFrameCard(
    episode: PlaytestEpisode,
    workspaceId: string,
    frame: PlaytestEpisode["frames"][number],
    index: number
): React.JSX.Element {
    const frameIndex = frame.frameIndex ?? index;
    const source = `/api/playtesting/episodes/${encodeURIComponent(episode.episodeId)}/media/${encodeURIComponent(frame.id)}?workspaceId=${encodeURIComponent(workspaceId)}`;
    const image = React.createElement("img", {
        src: source,
        alt: `Recorded game frame ${frameIndex + 1}${frame.step === undefined ? "" : ` at step ${frame.step}`}`,
        loading: "lazy",
        decoding: "async",
        className: "max-h-128 w-full rounded object-contain",
        "data-playtest-frame": frame.id
    });
    const captionText = `Recorded frame ${frameIndex + 1}${frame.step === undefined ? "" : ` · step ${frame.step}`}. Image retrieval is workspace-authorized.`;
    const caption = React.createElement("figcaption", { className: MUTED_META_CLASS }, captionText);
    const figure = React.createElement("figure", { className: "flex flex-col gap-2" }, image, caption);
    return React.createElement("li", { key: `${frame.id}:${frameIndex}`, className: "rounded border border-border bg-surface-raised p-3" }, figure);
}

function recordedFramesPanel(episode: PlaytestEpisode, workspaceId: string): React.JSX.Element {
    const title = heading("episode-media-heading", "Recorded frames");
    const empty = React.createElement(EmptyState, {
        variant: "inline",
        message: "No frame was recorded. This headless trace is structured data, not video."
    });
    const cards = episode.frames.map((frame, index) => recordedFrameCard(episode, workspaceId, frame, index));
    const list = React.createElement("ul", { className: "grid gap-4 sm:grid-cols-2", "aria-label": "Recorded game frames" }, ...cards);
    const content = episode.frames.length === 0 ? empty : list;
    return React.createElement("section", { className: LIST_PANEL_CLASS, "aria-labelledby": "episode-media-heading" }, title, content);
}

function analystReviewPanel(detail: ControlApiPlaytestingEpisodeDetailResponse, scope: PlaytestingScope): React.JSX.Element {
    const title = heading("episode-review-heading", "Analyst review");
    const review = reviewPanel(detail, scope);
    return React.createElement("section", { className: LIST_PANEL_CLASS }, title, review);
}

export function PlaytestingSessionView({ detail, scope, window, windowUnavailable }: PlaytestingSessionViewProperties): React.JSX.Element {
    const episode = detail.record;
    const defaultStep = defaultEpisodeInspectionStep(episode);
    const traceScope = defaultStep !== null && scope.step === null ? { ...scope, step: defaultStep } : scope;
    const decodedWindow = decodeTraceWindow(window);
    const pageProperties = {
        feature: "playtesting-session" as const,
        as: "article" as const,
        attributes: {
            "data-episode-id": episode.episodeId,
            "data-workspace": detail.workspaceId
        }
    };
    const navigation = playtestingSessionNavigation(episode, scope);
    const header = playtestingSessionHeader(episode, scope, decodedWindow);
    const measurements = playtestingSessionMeasurements(episode);
    const debrief = playerDebriefPanel(episode, detail.visualAssignment, detail.workspaceId, traceScope);
    const spectator = visualGameSpectatorStage(episode, traceScope, decodedWindow, detail.workspaceId);
    const scorecard = aiGameplayCriticScorecard(episode, detail.latestReview, scope);
    const discoveryReview = discoveryAnalystReview(detail.latestDiscoveryReview, scope);
    const metrics = episodeMetricsPanel(episode);
    const trace = recordedTraceWindowPanel(detail, traceScope, decodedWindow, windowUnavailable);
    const review = analystReviewPanel(detail, scope);
    const highlights = highlightClipsPanel(episode, detail.workspaceId, traceScope);
    const frames = recordedFramesPanel(episode, detail.workspaceId);
    return React.createElement(
        PageBody,
        pageProperties,
        navigation,
        header,
        measurements,
        debrief,
        spectator,
        scorecard,
        discoveryReview,
        metrics,
        trace,
        review,
        highlights,
        frames
    );
}
