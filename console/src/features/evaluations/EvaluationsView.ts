import {
    type EvaluationMetric,
    type EvaluationResult,
    isOpenTelemetrySpanId,
    type UsageTraceDetail,
    type UsageTraceSpan
} from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { FilterBar } from "../../components/filters/FilterBar.ts";
import { SelectField } from "../../components/forms/SelectField.ts";
import { CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailDrawer } from "../../components/panels/DetailDrawer.ts";
import { DetailGrid, DetailValue, StatGrid } from "../../components/panels/DetailGrid.ts";
import {
    NOT_OBSERVED_LABEL,
    NOT_OBSERVED_STATUS,
    NOT_OBSERVED_VALUE,
    StatusBadge,
    type StatusBadgeVariant
} from "../../components/status/StatusBadge.ts";
import { Tag } from "../../components/status/Tag.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { TabNav } from "../../components/tabs/Tabs.ts";
import { TraceStatus } from "../../components/traces/TraceStatus.ts";
import { namedAfterVisible } from "../../components/ui/accessible-name.ts";
import { formatSpanDuration } from "../../components/ui/duration.ts";
import { FIELD_GROUP_CLASS, TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import {
    ACTION_LINK_CLASS,
    MONO_ID_CLASS,
    MONO_VALUE_CLASS,
    MUTED_META_CLASS,
    MUTED_TEXT_CLASS,
    SECTION_LABEL_CLASS
} from "../../components/ui/text-classes.ts";
import { ERROR_TONE_CLASS, NEUTRAL_TONE_CLASS, SUCCESS_TONE_CLASS } from "../../components/ui/tones.ts";
import { agentDetailHref } from "../../lib/routes.ts";
import {
    clampEvaluationsPage,
    DEFAULT_EVALUATIONS_TAB,
    evaluationResultHref,
    EVALUATIONS_DETAIL_ANCHOR_ID,
    EVALUATIONS_HISTORY_ANCHOR_ID,
    EVALUATIONS_PAGE_SIZE,
    EVALUATIONS_TABS,
    EVALUATIONS_TRACE_HEADING_ID,
    evaluationsClearedHref,
    type EvaluationsFilterOptions,
    type EvaluationsFilters,
    evaluationsListHref,
    evaluationsPageCount,
    evaluationsPageHref,
    evaluationsPageRows,
    evaluationsTabHref,
    type EvaluationsTabId,
    evaluationTraceHref,
    hasActiveFilters,
    hasContradictoryWindow,
    hasExplicitVerdict,
    OUTCOME_FILTER_LABELS,
    reportedPrompt,
    traceSpanAnchorId
} from "./evaluations-url.ts";

/**
Evaluations resource view.

Two tabs over one bounded read of the evaluation store: the run history and a
comparison of outcomes across the targets those runs evaluated. Both describe
the same filtered window, so the summary above them and the tables below them
cannot disagree about which rows are being counted.
*/

export type EvaluationTraceLookup =
    | { readonly kind: "invalid-span-id" }
    | { readonly kind: "not-configured" }
    | { readonly kind: "not-found" }
    | { readonly kind: "unauthorized" }
    | { readonly kind: "http-error"; readonly status: number }
    | { readonly kind: "unavailable" }
    | { readonly kind: "observed"; readonly detail: UsageTraceDetail };

interface EvaluationsViewProperties {
    /**
  Already narrowed by `filters`; the page owns the read, the view owns the shape.
  */
    readonly evaluations: readonly EvaluationResult[];
    /**
  Rows in the fetched window before filtering, for the filter bar's count.
  */
    readonly availableCount?: number | undefined;
    /**
  Every result the source holds, which is more than `availableCount` whenever
  the read was capped.
  
  The page states this rather than letting the window describe itself: a
  filter summary that counts a capped window as the whole history tells an
  operator a filtered set is everything that exists.
  */
    readonly totalCount?: number | undefined;
    /**
  Whether the read returned a bounded window rather than the whole table.
  */
    readonly truncated?: boolean | undefined;
    readonly filters: EvaluationsFilters;
    readonly filterOptions: EvaluationsFilterOptions;
    /**
  Which section is showing. Defaults to the run history.
  */
    readonly tab?: EvaluationsTabId | undefined;
    /**
  Page of the narrowed window the history table shows. Defaults to the first.
  */
    readonly page?: number | undefined;
    /**
  Runs a time bound could not place, because their run time is not a readable
  instant.
  
  Stated on the page rather than absorbed into the counts. A row that cannot
  be placed is excluded from the match, and a denominator that quietly lost it
  would be a pass rate over a population nobody chose.
  */
    readonly unplaceable?: number | undefined;
    /**
  Runs that report no prompt and matched a prompt filter anyway.
  
  The inclusion is deliberate -- a row that named no prompt is not evidence it
  ran under another one, so dropping it would under-report the history -- but
  it used to be silent, which put "No prompt" rows under a bar reading
  "Prompt: release-notes". Stating the count keeps the rule and removes the
  contradiction.
  */
    readonly promptless?: number | undefined;
    /**
  Oldest run the bounded read holds, when the operator's window ends before
  it -- which means the window was never read, not that it is empty.
  
  Epoch milliseconds, straight from `unreadWindow`; the page owns the read and
  this is a fact about it, so the view takes the answer rather than
  re-deriving it from rows it was never given.
  */
    readonly oldestReadAt?: number | undefined;
    /**
  Result id opened in the detail drawer, or `null`.
  */
    readonly selection?: string | null | undefined;
    /**
  The span the URL names, when it names one this page accepts.
  
  The view is handed this rather than reading it back off `traceLookup`,
  because it is needed for links and not for rendering. The reader's answer
  is only available once a trace came back observed, and "close this run"
  still has to keep the selection on a page whose trace was not found --
  which is exactly when the trace panel has no other way to say which span it
  was about.
  */
    readonly spanId?: string | undefined;
    readonly traceLookup?: EvaluationTraceLookup | null | undefined;
}

/**
Verdict wording for one evaluation.

The three-way mapping is the target state's rule made literal: a run is
Passed or Failed only when its source supplied that verdict, and everything
else -- no verdict, an unrecognised one, a run with no metrics at all -- is
Not observed. The badge variant and the label are derived together so the
colour can never disagree with the word beside it.
*/
const PASSED_LABEL = "Passed";
const FAILED_LABEL = "Failed";
/**
The verdict of a result that recorded neither a pass nor a fail. It is a
category of retained result, counted and filtered like the other two, so it
is named as one rather than with the Console's missing-evidence word.
*/
const NO_VERDICT_LABEL = "No verdict";

/**
A verdict's status and its word, derived together.

Two literal tables were how this read before: one mapping `passed` to a badge
status and another mapping it to a word. They agreed today, and nothing tied
them -- so adding a verdict meant editing two lists, and the failure mode is a
badge whose colour contradicts the sentence next to it. One table cannot.
*/
function verdictOf(passed: boolean | null | undefined): {
    readonly status: StatusBadgeVariant;
    readonly label: string;
} {
    if (passed === true) return { status: "valid", label: PASSED_LABEL };
    if (passed === false) return { status: "invalid", label: FAILED_LABEL };
    return { status: "pending", label: NO_VERDICT_LABEL };
}

function outcomeBadge(evaluation: EvaluationResult): React.JSX.Element {
    const { status, label } = verdictOf(evaluation.passed);
    return React.createElement(StatusBadge, { status, label });
}

/**
A metric's own verdict, which is not the evaluation's outcome.
*/
function metricVerdict(metric: EvaluationMetric): {
    readonly label: string;
    readonly tone: string;
} {
    return {
        label: verdictOf(metric.pass).label,
        tone: metric.pass === true ? SUCCESS_TONE_CLASS : metric.pass === false ? ERROR_TONE_CLASS : NEUTRAL_TONE_CLASS
    };
}

/**
One metric as a chip.

`wrap` rather than the default truncation, because the chip carries three
separate facts -- the measurement's name, its value, and its verdict -- and
the verdict is what says whether this particular measurement passed. Cut at
`tool_failures: 4 · Fai…`, the chip stops being a reading and becomes a
measurement whose result is unknown, which is the one thing the target state
forbids inferring. Wrapping keeps all three.
*/
function metricChip(metric: EvaluationMetric): React.JSX.Element {
    const verdict = metricVerdict(metric);
    return React.createElement(Tag, {
        className: `font-mono ${verdict.tone}`,
        children: `${metric.name}: ${metric.value} · ${verdict.label}`,
        dataAttributes: { "data-evaluation-metric": metric.name }
    });
}

/**
The metric list inside a history row.

An evaluation with no metrics renders the same Not observed badge every other
unobserved verdict does, rather than an empty cell. The empty cell and the
missing measurement are different answers, and a blank box is indistinguishable
from a row that failed to render.
*/
function metricCell(evaluation: EvaluationResult): React.JSX.Element {
    if (evaluation.metrics.length === 0) {
        return React.createElement(StatusBadge, {
            status: NOT_OBSERVED_STATUS,
            label: NOT_OBSERVED_LABEL,
            title: "This evaluation reported no metrics, so none were observed."
        });
    }
    return React.createElement(
        "div",
        { className: "flex flex-wrap gap-2" },
        ...evaluation.metrics.map((metric) =>
            // The item needs its own `max-w-full`, not just the chip's. A flex item is
            // sized to max-content, so the chip's `max-w-full` would resolve against a
            // wrapper already as wide as the chip and constrain nothing -- the longest
            // metric would then paint past the cell instead of wrapping in it.
            React.createElement("span", { key: metric.name, className: "min-w-0 max-w-full" }, metricChip(metric))
        )
    );
}

/**
A timestamp, split so it can break between its parts, and never stamped with
an offset it did not read.

Both tables on this resource render a timestamp, and they did it two ways: the
history table matched a regex and the trace table sliced the raw string, and
both appended a `Z` the source never had to contain. A span stamped
`2026-10-05T09:31:00+02:00` rendered as `09:31:00Z` -- the same clock reading
under a zone label it was not in, which is a claim about the data, not about
formatting. The wire only requires a timestamp to *parse*: the trace validator
checks `Date.parse`, not the shape, and the evaluation validator checks only
that it is a string, so a `+02:00` offset, a date-only value, and an
unreadable one all reach the view intact.

The source's own offset is kept, then: `+02:00` stays `+02:00`, a value with
no offset shows none, and a value that is not an ISO instant is shown whole.
The zone is named rather than signed -- `Z` is Zulu, which is UTC, and the
Console says "UTC" because its own column headers and date fields say "UTC".

Both evaluation rows and trace spans use the shared toggle, keeping the
machine-readable instant and local display behavior consistent.
*/
function timestampCell(timestamp: string): React.JSX.Element {
    return React.createElement(InstantDisplay, {
        value: timestamp,
        label: "Evaluation time"
    });
}

/**
The drawer's subtitle is the same instant representation as the table cell.
*/
function runTimeInstant(timestamp: string): React.JSX.Element {
    return React.createElement(InstantDisplay, {
        value: timestamp,
        label: "Run time"
    });
}

/**
The value a prompt-less run reports instead of naming a prompt.
*/
const NO_PROMPT_LABEL = "No prompt";

/**
Where a link on this page should land.

The filters, the open tab, and the open page travel together, so every link
built below carries all three. Passing them separately is how a trace link
came to preserve the narrowing but drop the tab, landing the operator on the
results page after they had opened a comparison -- and how closing a run's
drawer would have thrown away the page of the history it was opened from.

Those three are dimensions of *one* reading, so a link that changes any of
them keeps the others. The two selections are a different kind of thing:
which run is open and which span is open are alternatives, and a link that
opens one closes the other -- opening a run from a trace, paging the list
while a run is open, clearing the filters from beside a trace. The page
renders both at once when a URL names both, but no link produces that pair,
so treating them as exclusive costs an operator nothing they could reach.

The rule exists because the alternative was five bugs of one shape. Read as a
table of what every link keeps, the three dimensions were carrying each other
and the selections were being dropped by links whose own labels promised
otherwise: the filter bar dropped the tab, a row dropped the page it was on,
and "Clear the filters and look for it in the whole retained history" dropped
the very run it offered to go to.
*/
interface EvaluationsNav {
    readonly filters: EvaluationsFilters;
    readonly tab: EvaluationsTabId;
    readonly page: number;
    /**
  The span the URL names, when it names one.
  
  Carried here rather than left to each call site because only the page knows
  it: the reader's answer is absent whenever the trace did not come back
  observed, and a link that must keep the selection still has to keep it on
  those pages.
  */
    readonly spanId?: string | undefined;
}

/**
The list for the current state: same filters, same tab, same page, neither
selection.

This is "back to the list", so it is what the trace panel offers when the
operator wants to leave the trace.
*/
function navListHref(nav: EvaluationsNav): string {
    return evaluationsListHref(nav.filters, { tab: nav.tab, page: nav.page });
}

/**
The same list with the run closed and the trace left open.

The drawer's link says "Close evaluation detail", so it closes the detail. It
used to hand back `navListHref`, which closed the trace as well -- and a page
whose URL named both a run and a span rendered both, so an operator who had
deliberately put them side by side lost the trace they were reading to close a
drawer, with no link anywhere to get back to it.

The result is a URL naming one selection rather than two, so this is not the
page rendering two panels at once by a link; it is the one link that undoes
one of them.
*/
function navCloseResultHref(nav: EvaluationsNav): string {
    return evaluationsListHref(nav.filters, {
        tab: nav.tab,
        page: nav.page,
        spanId: nav.spanId
    });
}

/**
What a row's trace reference actually is.

Three answers, decided once, because two surfaces render this field and they
had drifted into answering different questions: the history table checked
whether the value was a span id, and the run drawer did not check at all --
so the drawer showed a malformed reference as a real one, on the same run the
table beside it labelled "Invalid span". A malformed source must not read as a
valid one, and the drawer's title text is not an exception.
*/
type EvaluationTraceReference =
    { readonly kind: "none" } | { readonly kind: "invalid"; readonly reported: string } | { readonly kind: "openable"; readonly spanId: string };

function traceReferenceOf(evaluation: EvaluationResult): EvaluationTraceReference {
    if (!evaluation.spanId) return { kind: "none" };
    if (!isOpenTelemetrySpanId(evaluation.spanId)) {
        return { kind: "invalid", reported: evaluation.spanId };
    }
    return { kind: "openable", spanId: evaluation.spanId };
}

function traceReferenceNode(evaluation: EvaluationResult, nav: EvaluationsNav, variant: "table" | "drawer"): React.ReactNode {
    const reference = traceReferenceOf(evaluation);
    if (reference.kind === "none") {
        return React.createElement(StatusBadge, {
            status: NOT_OBSERVED_STATUS,
            label: NOT_OBSERVED_LABEL,
            title: "This evaluation did not report a trace reference."
        });
    }
    if (reference.kind === "invalid") {
        return React.createElement(StatusBadge, {
            status: "invalid",
            label: "Invalid span",
            title: `The reported trace reference is not a valid OpenTelemetry span id: ${reference.reported}`
        });
    }
    return React.createElement(
        NavigationLink,
        {
            href: evaluationTraceHref(nav.filters, reference.spanId, nav.tab, nav.page),
            className: variant === "table" ? `font-mono text-xs font-medium ${ACTION_LINK_CLASS}` : `font-mono text-xs ${ACTION_LINK_CLASS}`,
            "aria-label": `View trace for evaluation ${evaluation.id}`,
            dataAttributes: { "data-evaluation-trace-span-id": reference.spanId }
        },
        variant === "table" ? "View trace" : reference.spanId
    );
}

function traceReference(evaluation: EvaluationResult, nav: EvaluationsNav): React.ReactNode {
    return traceReferenceNode(evaluation, nav, "table");
}

function spanLink(spanId: string, nav: EvaluationsNav, isSelected: boolean): React.JSX.Element {
    const link = React.createElement(
        NavigationLink,
        {
            href: evaluationTraceHref(nav.filters, spanId, nav.tab, nav.page),
            className: `font-mono text-xs ${ACTION_LINK_CLASS}`,
            // `aria-current` is what makes the row findable rather than merely
            // different: colour alone is not something a screen reader reports, and
            // the page is server-rendered with no script to scroll it into view.
            "aria-label": isSelected ? `Open span ${spanId}, the selected span` : `Open span ${spanId}`,
            // The visible text is eight characters of a sixteen-character id, so this
            // is the recoverability the rest of this table already keeps: the start
            // time carries its full timestamp, the run detail its full run id, and the
            // span columns were the one place a shortened value had nothing behind it.
            //
            // The `aria-label` above already carries the full id, which is why this was
            // not visible to anyone testing with a screen reader -- the rows were
            // always distinguishable to one and not the other. And a prefix collision
            // is rare rather than impossible: OpenTelemetry ids are 128-bit random, so
            // two spans sharing their first eight hex digits is about 5 in a million
            // across 200 spans, but a source that numbers its spans structurally makes
            // it certain. Measured against a fixture of counter-derived ids, 199 of 200
            // rows rendered as `00000000` with nothing to tell them apart on hover.
            title: spanId,
            ...(isSelected && { "aria-current": "true" }),
            dataAttributes: {
                "data-trace-span-id": spanId,
                ...(isSelected && { "data-trace-selected": "true" })
            }
        },
        spanId.slice(0, 8)
    );
    return isSelected
        ? React.createElement(
              "span",
              {
                  // This chip used to carry `traceSpanAnchorId` itself, which made the
                  // fragment's target exist only in the observed state. It is now the
                  // panel that is named, in every state -- see `tracePanelProps` -- so
                  // the chip is a marker and nothing more, and one id in the document
                  // still resolves to exactly one element.
                  className: "inline-flex flex-wrap items-baseline gap-1.5"
              },
              link,
              React.createElement(
                  "span",
                  {
                      className: `text-micro font-medium uppercase tracking-wider ${MUTED_TEXT_CLASS}`
                  },
                  "Selected"
              )
          )
        : link;
}

/**
The trace table's columns, told which span the trace was opened for.

The selected id comes from `detail.selectedSpanId` -- the reader's answer --
and never from `nav.spanId`, the id in the URL. They are usually the same
string, and where they are not the reader is the authority: `queryTrace`
sends the URL's id to the Usage service and trusts the `selectedSpanId` that
comes back, since a service holding a partial trace may legitimately answer
about a span it retained. Marking the URL's id instead would point the marker
at a row the trace does not contain -- at the 200-span cap, marking nothing
at all, which is the state this exists to remove.
*/
function traceColumns(nav: EvaluationsNav, selectedSpanId: string): readonly ColumnDef<DataTableFeatures, UsageTraceSpan>[] {
    return [
        {
            id: "span",
            header: "Span",
            cell: ({ row: { original: span } }) => spanLink(span.spanId, nav, span.spanId === selectedSpanId),
            meta: {
                weight: 110
            }
        },
        {
            id: "parent",
            header: "Parent span",
            // Deliberately never the selected span. This is a link to *another* span,
            // so marking it would put `aria-current` on a second element in the same
            // document and claim two things are current.
            cell: ({ row: { original: span } }) => (span.parentSpanId ? spanLink(span.parentSpanId, nav, false) : "Root span"),
            meta: {
                weight: 110
            }
        },
        {
            id: "name",
            header: "Operation",
            cell: ({ row: { original: span } }) => span.spanName || NOT_OBSERVED_VALUE,
            meta: {
                weight: 200,
                align: "tokens"
            }
        },
        {
            id: "service",
            header: "Service",
            cell: ({ row: { original: span } }) => span.serviceName || NOT_OBSERVED_VALUE,
            meta: {
                weight: 130,
                align: "tokens"
            }
        },
        {
            id: "timestamp",
            header: "Start time",
            cell: ({ row: { original: span } }) => timestampCell(span.timestamp),
            meta: {
                // Sized for the longest honest clock reading, which is a `+HH:MM` offset
                // and not the nine characters of a bare `Z`. At 130 this column broke
                // `11:48:00+02:00` across two lines as `+02:0` and `0`, which is a
                // mid-token break of the very value the column exists to show.
                weight: 150,
                align: "tokens"
            }
        },
        {
            id: "duration",
            header: "Duration",
            cell: ({ row: { original: span } }) => React.createElement("span", { className: MONO_VALUE_CLASS }, formatSpanDuration(span.durationNs)),
            meta: {
                weight: 120
            }
        },
        {
            id: "status",
            header: "Span status",
            cell: ({ row: { original: span } }) => React.createElement(TraceStatus, { statusCode: span.statusCode }),
            meta: {
                weight: 120
            }
        }
    ];
}

const TRACE_UNAVAILABLE_MESSAGES: Readonly<
    Record<Exclude<EvaluationTraceLookup["kind"], "observed">, { readonly status: StatusBadgeVariant; readonly message: string }>
> = {
    "invalid-span-id": {
        status: "invalid",
        // The URL, not the evaluation. This state is reached by exactly one thing on
        // this page: the page checks `?spanId=` with the same
        // `isOpenTelemetrySpanId` the reader uses before it ever calls the reader,
        // so the reader's own `invalid-span-id` cannot arrive here. An operator who
        // hand-edited the URL, or followed a stale link, was told the selected
        // evaluation does not contain a trace reference -- a claim about an
        // evaluation that was never consulted, sending them to inspect the wrong
        // resource over a request they could fix themselves.
        message: "The span id in this URL is not a valid OpenTelemetry span id, so no trace was requested."
    },
    "not-configured": {
        status: "unavailable",
        message: "Trace lookup is not configured on the Console server."
    },
    "not-found": {
        status: NOT_OBSERVED_STATUS,
        message: "The referenced span was not observed in retained telemetry."
    },
    unauthorized: {
        status: "unavailable",
        message: "The Console's Usage credential was refused for this trace lookup."
    },
    unavailable: {
        status: "unavailable",
        message: "Trace details are currently unavailable."
    },
    "http-error": {
        status: "unavailable",
        message: "The Usage service answered this trace lookup with an error, so the trace is unknown rather than empty."
    }
};

/**
The run a link asked for, and the page could not show.

The trace selection above has five named states for every way a lookup can
come back empty; the run selection had none, and a `?result=` that resolved to
nothing rendered the same page as no selection at all. That is a link silently
doing nothing, in a table whose whole job is to say what each row is -- and it
has three ordinary causes here, each of which the view can name rather than
leave the operator to guess: a filter excluded the run, the bounded read never
fetched it, or the retained history holds no such id.

The lookup is over the *narrowed* window, so a filter is the commonest cause
by far: a bookmarked run plus a filter that excludes it used to render an
ordinary-looking list, as if the run had never been asked for. The way out is
one click, and the callout offers it.
*/
function renderMissingResult(selection: string, resultCounts: ResultCounts): React.JSX.Element {
    const reasons: string[] = [];
    if (resultCounts.narrowed) {
        reasons.push("The filters in this view exclude it.");
    }
    if (resultCounts.truncated) {
        reasons.push(
            `The read holds the most recent ${resultCounts.window} of ${resultCounts.total} retained results, so an older run is not here either.`
        );
    }
    if (reasons.length === 0) {
        reasons.push("The retained history holds no run with that id.");
    }

    return React.createElement(
        "div",
        {
            role: "alert",
            // The same arrival point the drawer is, for the same reason. A row link
            // names `#evaluation-detail-drawer` because the drawer is what it expects
            // to open; when a filter or the read's window means there is no run to
            // open, this callout is what answers instead, and without the anchor the
            // fragment resolved to nothing. Measured: `main.scrollTop` stayed at 0 and
            // `document.activeElement` stayed on `<body>` for both miss reasons, at
            // 390 and at 1280.
            //
            // The two elements are mutually exclusive -- one ternary picks between
            // them -- so this id still resolves to exactly one element in the
            // document. What it names is the *answer to the request*, not the
            // element's role, which is what makes it safe to share: the callout and
            // the drawer are both correct places for the link to land, and which one
            // renders is a fact about the data rather than about the link.
            id: EVALUATIONS_DETAIL_ANCHOR_ID,
            tabIndex: -1,
            className: `${CALLOUT_WARNING_CLASS} scroll-mt-4`,
            "data-feature": "evaluation-detail",
            "data-detail-state": "not-found",
            "data-evaluation-missing-id": selection
        },
        React.createElement("p", null, `Run ${selection} is not in this view.`, " ", reasons.join(" ")),
        resultCounts.narrowed
            ? React.createElement(
                  NavigationLink,
                  {
                      href: evaluationsClearedHref({ resultId: selection }),
                      className: `text-xs ${ACTION_LINK_CLASS}`,
                      dataAttributes: { "data-evaluations-clear": "true" }
                  },
                  "Clear the filters and look for it in the whole retained history"
              )
            : null
    );
}

/**
The attributes every trace panel carries, whatever state it is in.

A row's "View trace" link names `#evaluation-trace-span-<spanId>`, and the
panel is the thing that link is trying to reach. The anchor used to sit on the
"Selected" chip inside the *observed* panel, so it existed only when the trace
loaded: with the source answering 404 the panel rendered its alert, carried no
id at all, and the fragment resolved to nothing. Measured in Chromium the
browser then stayed at `scrollY` 0 with the failure callout 487px below at
1280 and 1137px below at 390 -- the operator lands at the top of the page and
is never shown the one sentence that explains the failure.

So the anchor belongs to the panel rather than to one state of it. Whether a
lookup succeeds is the one thing about arriving here that the operator does not
get to choose, and it must not decide where they land.

`tabIndex: -1` moves the keyboard with the viewport, the same arrangement the
history heading and the drawer already use. Absent for an invalid span id,
because a URL the page has declared unreadable names no element to land on.
*/
function tracePanelProperties(state: EvaluationTraceLookup["kind"], spanId: string | undefined): Record<string, unknown> {
    return {
        // One owner for the panel's identity and its arrival point, so a state
        // added later cannot render a panel that is neither marked nor reachable.
        "data-feature": "evaluation-trace-detail",
        "data-trace-state": state,
        ...(spanId !== undefined && { id: traceSpanAnchorId(spanId), tabIndex: -1 })
    };
}

function renderTraceLookup(traceLookup: EvaluationTraceLookup, nav: EvaluationsNav, spanId: string | undefined): React.JSX.Element {
    if (traceLookup.kind !== "observed") {
        const { status, message } = TRACE_UNAVAILABLE_MESSAGES[traceLookup.kind];
        const backLink = React.createElement(
            NavigationLink,
            {
                href: navListHref(nav),
                className: ACTION_LINK_CLASS
            },
            "Back to evaluations"
        );
        return React.createElement(
            React.Fragment,
            null,
            React.createElement(
                "div",
                {
                    role: "alert",
                    // `scroll-mt-4` for the same reason the history heading carries one:
                    // the scrollport is `<main>` -- the shell is `h-screen overflow-hidden`
                    // and never scrolls the window -- so without the margin the panel
                    // arrives flush against its top edge with its own padding shaved.
                    className: `${CALLOUT_WARNING_CLASS} scroll-mt-4`,
                    ...tracePanelProperties(traceLookup.kind, spanId),
                    "data-status": status
                },
                message
            ),
            // The way back the observed state offers, given to the states that did not
            // have one. A trace lookup that failed is reached by hand-editing the URL
            // or by following a link to a span telemetry no longer holds, and every one
            // of those states rendered the message and nothing else -- so the one case
            // where an operator most needs to try a different span offered no way to
            // reach one. The alert stays its own element so assistive technology
            // announces the message and not the link text.
            React.createElement("p", { className: "text-xs" }, backLink)
        );
    }

    const { detail } = traceLookup;
    const backLink = React.createElement(
        NavigationLink,
        {
            href: navListHref(nav),
            className: `text-xs ${ACTION_LINK_CLASS}`
        },
        "Back to evaluations"
    );
    const traceIdValue = React.createElement(
        "span",
        null,
        "Trace ID: ",
        React.createElement("code", { className: "font-mono text-fg" }, detail.traceId)
    );
    // The selection in full. Every span cell shows an eight-character prefix
    // to fit the column, so the id the URL was opened with -- the one an
    // operator pastes into a telemetry query -- is otherwise only ever
    // visible by reading `?spanId=`. Naming it here is also what lets the
    // marker in the table be an assertion rather than a hope: the reader
    // refuses a detail whose `selectedSpanId` is not among its own spans
    // (`parseOpenLITTraceDetail`), so an observed trace always contains the
    // selected span and exactly one row is marked.
    const selectedSpanValue = React.createElement(
        "span",
        { "data-trace-selected-span": detail.selectedSpanId },
        "Selected span: ",
        React.createElement("code", { className: "font-mono text-fg" }, detail.selectedSpanId)
    );
    return React.createElement(
        "section",
        {
            className: `flex flex-col gap-4 ${LIST_PANEL_CLASS} scroll-mt-4`,
            "aria-labelledby": EVALUATIONS_TRACE_HEADING_ID,
            ...tracePanelProperties(traceLookup.kind, spanId),
            "data-trace-partial": detail.partial ? "true" : "false"
        },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-3" },
            React.createElement("h2", { id: EVALUATIONS_TRACE_HEADING_ID, className: SECTION_HEADING_CLASS }, "Trace detail"),
            backLink
        ),
        React.createElement(
            "div",
            { className: "flex flex-wrap gap-4 text-xs text-fg-secondary" },
            traceIdValue,
            React.createElement("span", null, `${detail.spans.length} span${detail.spans.length === 1 ? "" : "s"} shown`),
            selectedSpanValue,
            detail.partial
                ? React.createElement(
                      "span",
                      { role: "status", className: "text-warning" },
                      "Trace is partial; additional spans were omitted by the bounded result limit."
                  )
                : null
        ),
        React.createElement<DataTableProperties<UsageTraceSpan>>(DataTable, {
            data: detail.spans,
            columns: traceColumns(nav, detail.selectedSpanId),
            keyExtractor: (span) => span.spanId,
            emptyMessage: "No trace spans were observed."
        })
    );
}

/**
The drawer's trace value, which is the same three answers as the table's --
and now the same answers, not merely the same three.

It used to be plain text for any reported span, valid or not, while the table
beside it linked the valid ones and labelled the malformed ones "Invalid
span". So opening a run to read it either offered no way onward to its trace,
or presented a value the page had already decided is not a span id as though
it were one. The decision belongs to `traceReferenceOf`; only the typography
is the drawer's own.
*/
function drawerTraceValue(evaluation: EvaluationResult, nav: EvaluationsNav): React.ReactNode {
    return traceReferenceNode(evaluation, nav, "drawer");
}

/**
The detail drawer for one evaluation run.

The table carries the run's identity and its verdicts; the measurements
themselves are too long to also fit there without cutting them, which is the
same reason an unselected row shows a metric count rather than a metric list.
Opening a run is where the numbers are read.
*/
function evaluationPromptLink(prompt: string): React.ReactElement {
    return React.createElement(EntityLink, { href: `/prompts/${encodeURIComponent(prompt)}` }, prompt);
}

function renderResultDetail(evaluation: EvaluationResult, nav: EvaluationsNav): React.JSX.Element {
    const prompt = reportedPrompt(evaluation);
    const traceValue = drawerTraceValue(evaluation, nav);
    // The four detail values are built here rather than inside the drawer's own
    // element tree: a value's own contents are already a call, and nesting that
    // call inside the drawer, the grid and the value would bury the value's
    // content three levels deep.
    const roleValue = React.createElement(
        DetailValue,
        { key: "role", label: "Target role" },
        React.createElement(EntityLink, { href: agentDetailHref(evaluation.agentRole) }, evaluation.agentRole)
    );
    const modelValue = React.createElement(DetailValue, { key: "model", label: "Model" }, evaluation.model);
    const promptValue = React.createElement(DetailValue, { key: "prompt", label: "Prompt" }, prompt ? evaluationPromptLink(prompt) : NO_PROMPT_LABEL);
    const traceDetailValue = React.createElement(
        DetailValue,
        {
            key: "trace",
            label: "Trace span",
            // The span id is a machine value with no natural break, so it keeps
            // the drawer's own monospace treatment rather than the cell treatment
            // the history table uses.
            valueClassName: null
        },
        traceValue
    );
    return React.createElement(
        DetailDrawer,
        {
            title: evaluation.id,
            badges: outcomeBadge(evaluation),
            subtitle: runTimeInstant(evaluation.timestamp),
            closeHref: navCloseResultHref(nav),
            closeLabel: "Close evaluation detail",
            // What `evaluationResultHref` names, so the row link that opened this
            // drawer lands on it rather than at the top of the document above it.
            anchorId: EVALUATIONS_DETAIL_ANCHOR_ID,
            dataAttributes: { "data-feature": "evaluation-detail" }
        },
        React.createElement(DetailGrid, { columns: 4 }, roleValue, modelValue, promptValue, traceDetailValue),
        React.createElement(
            "div",
            { className: "flex flex-col gap-2" },
            React.createElement("h3", { className: SECTION_LABEL_CLASS }, evaluation.metrics.length === 1 ? "Metric" : "Metrics"),
            evaluation.metrics.length === 0
                ? React.createElement(StatusBadge, {
                      status: NOT_OBSERVED_STATUS,
                      label: NOT_OBSERVED_LABEL,
                      title: "This evaluation reported no metrics, so none were observed."
                  })
                : React.createElement<DataTableProperties<EvaluationMetric>>(DataTable, {
                      data: evaluation.metrics,
                      keyExtractor: (metric) => metric.name,
                      emptyMessage: "No metrics were observed for this evaluation.",
                      columns: [
                          {
                              id: "metric",
                              header: "Metric",
                              cell: ({ row: { original: metric } }) => metric.name,
                              meta: {
                                  weight: 260,
                                  align: "tokens"
                              }
                          },
                          {
                              id: "value",
                              header: "Value",
                              cell: ({ row: { original: metric } }) => String(metric.value),
                              meta: {
                                  weight: 140,
                                  align: "tokens"
                              }
                          },
                          {
                              id: "verdict",
                              header: "Verdict",
                              cell: ({ row: { original: metric } }) =>
                                  React.createElement(StatusBadge, {
                                      ...verdictOf(metric.pass)
                                  }),
                              meta: {
                                  weight: 150
                              }
                          }
                      ]
                  })
        )
    );
}

/**
Outcome counts for one group of runs, used by both comparison tables.
*/
interface OutcomeTally {
    readonly runs: number;
    readonly passed: number;
    readonly failed: number;
    readonly notObserved: number;
}

/**
One collator for every comparison order.

`localeCompare` builds an `Intl.Collator` on every call, and this table sorts
once per group per render; hoisting it keeps the ordering identical and the
cost off the render path.
*/
const COMPARISON_COLLATOR = new Intl.Collator("en");

const EMPTY_TALLY: OutcomeTally = {
    runs: 0,
    passed: 0,
    failed: 0,
    notObserved: 0
};

/**
One run folded into a set of counts.

The single place a verdict becomes a number. The stat cards and the comparison
tables used to count separately -- the cards with three `.filter()` passes, the
tables with this arithmetic -- and the two were free to drift, which is how a
page could show a pass rate over one population and a Failed count over
another.
*/
function addRun(counts: OutcomeTally, evaluation: EvaluationResult): OutcomeTally {
    return {
        runs: counts.runs + 1,
        passed: counts.passed + (evaluation.passed === true ? 1 : 0),
        failed: counts.failed + (evaluation.passed === false ? 1 : 0),
        notObserved: counts.notObserved + (hasExplicitVerdict(evaluation) ? 0 : 1)
    };
}

/**
The outcome counts for a set of runs, in one pass.
*/
function tallyOutcomes(evaluations: readonly EvaluationResult[]): OutcomeTally {
    let counts = EMPTY_TALLY;
    for (const evaluation of evaluations) {
        counts = addRun(counts, evaluation);
    }
    return counts;
}

function tallyBy(evaluations: readonly EvaluationResult[], key: (evaluation: EvaluationResult) => string): ReadonlyMap<string, OutcomeTally> {
    const tallies = new Map<string, OutcomeTally>();
    for (const evaluation of evaluations) {
        const name = key(evaluation);
        tallies.set(name, addRun(tallies.get(name) ?? EMPTY_TALLY, evaluation));
    }
    return tallies;
}

/**
The runs whose verdict the source actually supplied.
*/
function observedVerdicts(counts: OutcomeTally): number {
    return counts.passed + counts.failed;
}

/**
Pass rate over the runs whose verdict was actually supplied.

The denominator is the explicit verdicts and never the row count. A store
where most runs report no verdict would otherwise score a single pass as 100%,
which is the score-threshold inference the target state rules out.
*/
/**
The share of explicit verdicts that passed. Runs whose verdict was never
observed leave the rate unobserved; a tally with no runs at all has no rate to
observe, which is a measured empty rather than a missing reading.
*/
function passRate(counts: OutcomeTally): string {
    const observed = observedVerdicts(counts);
    if (observed > 0) return `${Math.round((counts.passed / observed) * 100)}%`;
    return counts.runs === 0 ? "No results" : NOT_OBSERVED_LABEL;
}

function comparisonColumns(
    label: string,
    hrefFor?: (name: string) => string
): readonly ColumnDef<DataTableFeatures, readonly [string, OutcomeTally]>[] {
    return [
        {
            id: "target",
            header: label,
            cell: ({ row }) => {
                const [name] = row.original;
                return React.createElement(EntityLink, { href: hrefFor?.(name), className: MONO_ID_CLASS }, name);
            },
            meta: {
                weight: 260,
                align: "tokens"
            }
        },
        {
            id: "runs",
            header: "Runs",
            cell: ({ row }) => {
                const [, counts] = row.original;
                return React.createElement("span", { className: MONO_VALUE_CLASS }, counts.runs);
            },
            meta: {
                weight: 90
            }
        },
        {
            id: "passed",
            header: "Passed",
            cell: ({ row }) => {
                const [, counts] = row.original;
                return React.createElement("span", { className: MONO_VALUE_CLASS }, counts.passed);
            },
            meta: {
                weight: 100
            }
        },
        {
            id: "failed",
            header: "Failed",
            cell: ({ row }) => {
                const [, counts] = row.original;
                return React.createElement("span", { className: MONO_VALUE_CLASS }, counts.failed);
            },
            meta: {
                weight: 100
            }
        },
        {
            id: "not-observed",
            header: NO_VERDICT_LABEL,
            // A zero here is not an achievement, so it is a plain count rather than a
            // success badge. Colouring `0` green read as "this target is healthy" on a
            // row whose only other reading was a pass rate -- a claim about quality
            // that the source never made. Only a non-zero count gets the badge, and
            // then it is the marker the column exists for.
            cell: ({ row }) => {
                const [, counts] = row.original;
                return counts.notObserved === 0
                    ? React.createElement("span", { className: MONO_VALUE_CLASS }, "0")
                    : React.createElement(StatusBadge, {
                          status: "pending",
                          label: String(counts.notObserved)
                      });
            },
            meta: {
                weight: 150
            }
        },
        {
            id: "pass-rate",
            header: "Pass rate",
            cell: ({ row }) => {
                const [, counts] = row.original;
                return React.createElement("span", { className: MONO_VALUE_CLASS }, passRate(counts));
            },
            meta: {
                weight: 120
            }
        }
    ];
}

function renderComparison(
    title: string,
    description: string,
    label: string,
    evaluations: readonly EvaluationResult[],
    key: (evaluation: EvaluationResult) => string,
    hrefFor?: (name: string) => string
): React.JSX.Element {
    const rows = [...tallyBy(evaluations, key)].sort(([left], [right]) => COMPARISON_COLLATOR.compare(left, right));
    return React.createElement(
        "div",
        { className: "flex flex-col gap-3" },
        // h2, like every other section heading in this module -- "Evaluation
        // history" on the results tab and "Trace detail" on the drawer. These two
        // were the only ones at h3, and nothing sat between them and the page's h1,
        // so the comparisons tab's outline read "Evaluations" and then two h3s with
        // no parent saying which section they belonged to. They are not subsections
        // of anything; each is a whole section of the tab, so they are peers of
        // "Evaluation history" and belong at the same level.
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, title),
        React.createElement("p", { className: MUTED_META_CLASS }, description),
        React.createElement<DataTableProperties<readonly [string, OutcomeTally]>>(DataTable, {
            data: rows,
            columns: comparisonColumns(label, hrefFor),
            keyExtractor: ([name]) => name,
            emptyMessage: `No evaluation targets were observed in this view, so there is nothing to compare by ${label.toLowerCase()}.`
        })
    );
}

/**
Which slice of the narrowed window the history table is showing.

Rendered only under the history tab, and that is the contract rather than an
omission: comparisons fold every row in the window into one line per group, so
there are a handful of lines to show and none to page through. The `tab` still
travels with every link here because the one bug this resource had twice --
a link that preserved the narrowing and dropped the section, or vice versa --
is exactly the one a pager that assumed its tab would invite.

The page is a plain link, so paging needs no JavaScript and the current page
is an address. Previous/next render as disabled-looking spans rather than
disappearing so the row does not change width as the operator reaches either
end of the window -- a control that appears and disappears is a control that
moves the thing you are aiming at.
*/
function renderPager(filters: EvaluationsFilters, tab: EvaluationsTabId, page: number, totalRows: number): React.JSX.Element | null {
    const pageCount = evaluationsPageCount(totalRows);
    const current = clampEvaluationsPage(page, totalRows);
    const firstRow = (current - 1) * EVALUATIONS_PAGE_SIZE + 1;
    const lastRow = Math.min(current * EVALUATIONS_PAGE_SIZE, totalRows);

    const step = (target: number, label: string, isEnabled: boolean): React.JSX.Element => {
        const sharedProperties = { "aria-label": label };
        const stepAttributes = { "data-evaluations-page-step": String(target) };
        return isEnabled
            ? React.createElement(
                  NavigationLink,
                  {
                      ...sharedProperties,
                      href: evaluationsPageHref(filters, target, tab),
                      className: `rounded border border-border px-3 py-1 text-xs ${ACTION_LINK_CLASS}`,
                      dataAttributes: stepAttributes
                  },
                  label
              )
            : React.createElement(
                  "span",
                  {
                      ...sharedProperties,
                      ...stepAttributes,
                      className: `rounded border border-border px-3 py-1 opacity-50 ${MUTED_META_CLASS}`,
                      "aria-disabled": "true"
                  },
                  label
              );
    };

    return React.createElement(
        "nav",
        {
            "aria-label": "Evaluation history pages",
            className: "flex flex-wrap items-center justify-between gap-3",
            "data-feature": "evaluations-pager",
            "data-evaluations-page": String(current),
            "data-evaluations-page-count": String(pageCount)
        },
        React.createElement(
            "p",
            {
                className: MUTED_META_CLASS,
                "data-evaluations-page-range": "true"
            },
            // The range is over the rows the filters selected, which is not the rows
            // on screen and not the rows the store holds. The filter bar's sentence
            // above states how large that window is; this states which part of it the
            // table is on, so neither number has to be inferred from the other.
            //
            // An empty view has no first row, and the arithmetic below is right for a
            // non-empty window while producing "Rows 1-0 of 0" for an empty one --
            // which reads as a broken range rather than as the absence it is. So the
            // empty case is said rather than computed.
            totalRows === 0 ? "No results in this view" : `Rows ${firstRow}–${lastRow} of ${totalRows} in this view`
        ),
        pageCount > 1
            ? React.createElement(
                  "div",
                  { className: "flex items-center gap-2" },
                  step(current - 1, "Previous", current > 1),
                  React.createElement(
                      "span",
                      {
                          className: MUTED_META_CLASS,
                          "data-evaluations-page-label": "true"
                      },
                      `Page ${current} of ${pageCount}`
                  ),
                  step(current + 1, "Next", current < pageCount)
              )
            : null
    );
}

/**
One end of the run-time window.

The label says UTC because that is what the bound is: a day is midnight UTC to
midnight UTC, and "Friday" here means the UTC Friday, which is not the
operator's Friday everywhere. `/usage`'s custom range already phrases it this
way, and two surfaces that both narrow time and disagree about the timezone
would be worse than one that says so.

`min`/`max` cross-link the two controls so a browser rejects an inverted range
rather than the operator submitting one and getting an empty table. The
server-side parse re-checks regardless: a constraint on an input is a
convenience, not a rule.
*/
function runTimeBound(name: "from" | "until", label: string, value: string, other: string): React.JSX.Element {
    return React.createElement(
        "label",
        { className: FIELD_GROUP_CLASS },
        React.createElement("span", null, `${label} (UTC):`),
        React.createElement("input", {
            type: "date",
            name,
            defaultValue: value,
            ...(name === "from" ? { max: other || undefined } : { min: other || undefined }),
            "aria-label": `Runs ${name === "from" ? "from" : "up to"} this UTC date`,
            className: TEXT_CONTROL_CLASS,
            "data-evaluations-bound": name
        })
    );
}

/**
The things a view can hold back, as one value rather than a tuple.
*/
interface ViewCaveats {
    /**
  Whether the window's own two bounds exclude every instant, and the bounds
  themselves so the sentence can name which one to move.
  */
    readonly contradictory?: { readonly from: string; readonly until: string } | undefined;
    readonly unplaceable: number;
    readonly promptless: number;
    /**
  Oldest run the bounded read holds, when the window ends before it.
  */
    readonly oldestReadAt?: number | undefined;
    readonly readRows: number;
    readonly storeTotal: number;
}

/**
What this view could not include, said next to the controls that decided it.

Three ways a filter can fail to show what the operator asked for, and all
three are stated rather than absorbed. A run the window cannot place is
excluded from every count. A run that reports no prompt matches any prompt
filter, because a row that named no prompt is not evidence that it ran under
some other one and dropping it would under-report the history -- which used
to be invisible, putting rows reading "No prompt" directly under a bar reading
"Prompt: release-notes", a contradiction in one viewport. And a window older
than the bounded read was never read at all, which used to render as an empty
history against a store holding five thousand rows.

Grouped immediately under the filter bar rather than beside the counts,
because each sentence explains a control the operator just used, and a caveat
about a filter belongs where the filter is.
*/
function renderViewCaveats({ contradictory, unplaceable, promptless, oldestReadAt, readRows, storeTotal }: ViewCaveats): React.JSX.Element | null {
    const lines: React.ReactNode[] = [];
    // First, because it is the one cause that needs no data to establish and is
    // the only one of them the operator can fix without changing what the page
    // has read. The others describe what the history holds; this one describes
    // what the URL asked for.
    if (contradictory !== undefined) {
        lines.push(
            `this window holds no instants at all: From ${contradictory.from} is after To ${contradictory.until}, so it is empty whatever the retained history contains`
        );
    }
    if (unplaceable > 0) {
        lines.push(
            `${unplaceable} ${unplaceable === 1 ? "run reports" : "runs report"} no readable run time and cannot be placed in this time window`
        );
    }
    if (promptless > 0) {
        lines.push(`${promptless} ${promptless === 1 ? "run reports" : "runs report"} no prompt and therefore match any prompt filter`);
    }
    if (oldestReadAt !== undefined) {
        const oldestReadAtIso = new Date(oldestReadAt).toISOString();
        lines.push(
            React.createElement(
                React.Fragment,
                null,
                "Runs before ",
                React.createElement(InstantDisplay, {
                    value: oldestReadAtIso,
                    label: "Oldest retained run time"
                }),
                ` were never read — the read holds the most recent ${readRows} of ${storeTotal} retained results — so this view is empty because it was not read, not because nothing ran`
            )
        );
    }
    if (lines.length === 0) return null;
    return React.createElement(
        "div",
        {
            className: "flex flex-col gap-1 text-xs text-fg-secondary",
            role: "status",
            "data-evaluations-caveats": "true",
            ...(contradictory !== undefined && {
                "data-evaluations-contradictory-window": "true"
            }),
            ...(unplaceable > 0 && {
                "data-evaluations-unplaceable": String(unplaceable)
            }),
            ...(promptless > 0 && {
                "data-evaluations-promptless": String(promptless)
            }),
            ...(oldestReadAt !== undefined && {
                "data-evaluations-unread-window": String(oldestReadAt)
            })
        },
        ...lines.map((line, index) => React.createElement("p", { key: index }, line, "."))
    );
}

/**
One instant, in the same shape the Run Time column renders it.

A caveat quoting a timestamp in a different format from the column it is
explaining is one more thing to translate before the two can be compared, and
the comparison is the whole reason the timestamp is there.
*/
function filterSelect(
    name: "outcome" | "role" | "model" | "prompt",
    label: string,
    options: readonly { readonly value: string; readonly label: string }[],
    selected: string
): React.JSX.Element {
    return React.createElement(SelectField, {
        id: `evaluations-filter-${name}`,
        name,
        label,
        defaultValue: selected === "" ? "" : selected,
        options,
        testId: `evaluations-${name}`
    });
}

/**
How much of the history is on screen.

The read is capped and the filters narrow further, so four numbers can differ:
how many rows are shown, how many the window held, how many the source has,
and whether either filter or cap is in play. Both the filter bar's sentence and
the stat card are built from this one value, because the previous wording --
"N retained results" -- used the window and said nothing about the rest, which
made a capped read describe itself as the complete history.
*/
interface ResultCounts {
    readonly shown: number;
    readonly window: number;
    readonly total: number;
    readonly narrowed: boolean;
    readonly truncated: boolean;
}

/**
"1 retained result", "N retained results".

A store holding exactly one evaluation is not an exotic state -- it is what a
workspace looks like the first time anything is evaluated, and it is the first
sentence a new operator reads. Every branch that ends in the noun goes through
this, including the capped one: `truncated` is the driver's own flag, so the
Console cannot claim that a cap implies a store of two or more.
*/
function retainedResultCount(count: number): string {
    return `${count} retained result${count === 1 ? "" : "s"}`;
}

function resultSummary({ shown, window, total, narrowed, truncated }: ResultCounts): string {
    if (!truncated) {
        return narrowed ? `${shown} of ${retainedResultCount(total)}` : retainedResultCount(total);
    }
    // Narrowing must not drop the size of the store. "3 of 6 in the most recent 6"
    // reads as "3 of everything" to anyone who did not already have the
    // unfiltered line open beside it, which is exactly the moment the number
    // matters -- the filter matched a handful of rows and the operator is deciding
    // whether that is a small problem or a window too small to see the problem.
    return narrowed ? `${shown} of the most recent ${window} · ${total} retained` : `Most recent ${window} of ${retainedResultCount(total)}`;
}

/**
The stat card for the same numbers, as a value rather than a sentence.

This card used to read `evaluations.length` under the title "Total
Evaluations", which is the lie the filter bar was just rewritten to stop
telling: filtered, it reported three as the total; capped, it reported the
window as the whole table. The value is now the store's own size and the
subtitle states the relationship to what is on screen, so the card and the
sentence above it cannot disagree about either number.

The subtitle counts rows, never pages. "334 of the most recent 1000 shown"
became ambiguous the moment the table started showing 50 rows at a time: 50
are on the table, 334 are in the view, and "shown" pointed at both. It now
says "in this view", the same phrase the pager uses for its own range, so one
word names one population across the page.
*/
function retainedResults({ shown, window, total, narrowed, truncated }: ResultCounts): {
    readonly value: number;
    readonly subtitle: string | null;
} {
    if (narrowed && truncated) {
        return {
            value: total,
            subtitle: `${shown} of the most recent ${window} in this view`
        };
    }
    if (narrowed) {
        return {
            value: total,
            subtitle: `${shown} of ${total} match these filters`
        };
    }
    return { value: total, subtitle: truncated ? `the most recent ${window} in this view` : null };
}

export function EvaluationsView({
    evaluations,
    availableCount = evaluations.length,
    totalCount,
    truncated = false,
    filters,
    filterOptions,
    tab = DEFAULT_EVALUATIONS_TAB,
    page = 1,
    unplaceable = 0,
    promptless = 0,
    oldestReadAt,
    selection = null,
    spanId,
    traceLookup = null
}: EvaluationsViewProperties): React.JSX.Element {
    const counts = tallyOutcomes(evaluations);
    const observedOutcomes = observedVerdicts(counts);
    const narrowed = hasActiveFilters(filters);
    const resultCounts: ResultCounts = {
        shown: evaluations.length,
        window: availableCount,
        total: totalCount ?? availableCount,
        narrowed,
        truncated
    };
    const retained = retainedResults(resultCounts);
    // Which rows the two comparison tables are talking about, named the same way
    // the pager and the cards name them, so one page cannot describe its own
    // contents two different ways.
    const comparedRuns = narrowed ? "Every run in this view" : "Every retained run";
    const nav: EvaluationsNav = { filters, tab, page, spanId };
    const selectedEvaluation = selection === null ? null : (evaluations.find((evaluation) => evaluation.id === selection) ?? null);

    const columns: ColumnDef<DataTableFeatures, EvaluationResult>[] = [
        {
            id: "target",
            header: "Target",
            cell: ({ row: { original: evaluation } }) => {
                const prompt = reportedPrompt(evaluation);
                return React.createElement(
                    "div",
                    { className: "flex flex-col gap-0.5" },
                    React.createElement(
                        NavigationLink,
                        {
                            href: evaluationResultHref(filters, evaluation.id, tab, page),
                            className: `font-mono text-xs font-semibold ${ACTION_LINK_CLASS}`,
                            // The visible text is the role, and roles repeat: a fifty-row page
                            // over six roles announced six words fifty times, with nothing to
                            // tell a non-sighted operator which run they were on. The trace
                            // link in the same row already names itself with the evaluation id,
                            // so this adopts the convention the row's other link set rather
                            // than inventing one.
                            "aria-label": namedAfterVisible(evaluation.agentRole, `Open detail for evaluation ${evaluation.id}`),
                            dataAttributes: { "data-evaluation-result-id": evaluation.id }
                        },
                        evaluation.agentRole
                    ),
                    // The prompt is the axis the Prompts resource links in on and the axis
                    // the filter narrows by, so a history that cannot show it makes both of
                    // those links land on a row set the operator cannot reason about.
                    prompt === undefined
                        ? React.createElement(StatusBadge, {
                              status: NOT_OBSERVED_STATUS,
                              label: NO_PROMPT_LABEL,
                              title: "This evaluation did not report a prompt."
                          })
                        : React.createElement(
                              "span",
                              {
                                  className: `${MUTED_META_CLASS} break-words`,
                                  "data-evaluation-prompt": true
                              },
                              evaluationPromptLink(prompt)
                          )
                );
            },
            meta: {
                // The role and the prompt are one identity -- what the run evaluated -- so
                // they share a column rather than each taking ~120px of a 864px budget
                // that seven columns cannot divide without crushing a badge. Merging them
                // is what lets Metrics hold a whole metric chip on one line instead of
                // breaking every name mid-token.
                //
                // `tokens`, not `truncate`: a role is an identifier, and cutting
                // `browser-tester` to `browser-…` leaves a prefix that names no role at
                // all. Wrapping breaks it at its own hyphens instead, so every line is a
                // true substring and the whole name is always on screen.
                weight: 132,
                align: "tokens"
            }
        },
        {
            id: "model",
            header: "Model",
            cell: ({ row: { original: evaluation } }) => React.createElement("span", { className: MONO_VALUE_CLASS }, evaluation.model),
            meta: {
                weight: 130,
                align: "tokens"
            }
        },
        {
            id: "metrics",
            header: "Metrics",
            cell: ({ row }) => metricCell(row.original),
            meta: {
                // The widest column, and deliberately so. The metric list is the reason
                // the row exists, and every chip carries its own verdict; a budget that
                // fits half a chip reports two halves of one reading rather than one
                // reading. It wraps between chips rather than between characters.
                weight: 200,
                align: "tokens"
            }
        },
        {
            id: "outcome",
            header: "Outcome",
            cell: ({ row }) => outcomeBadge(row.original),
            meta: {
                weight: 144
            }
        },
        {
            id: "trace",
            header: "Trace",
            cell: ({ row: { original: evaluation } }) => traceReference(evaluation, nav),
            meta: {
                weight: 144
            }
        },
        {
            id: "timestamp",
            header: "Run Time",
            cell: ({ row: { original: evaluation } }) => timestampCell(evaluation.timestamp),
            meta: {
                weight: 104,
                align: "tokens"
            }
        }
    ];

    const emptyMessage = narrowed
        ? "No evaluation results match these filters. Clear or widen them to see the rest of the retained history."
        : "No evaluation results are present in the available history.";

    const outcomeFilterOptions = Object.entries(OUTCOME_FILTER_LABELS).map(([value, text]) => ({
        value,
        label: text
    }));
    const roleFilterOptions = [{ value: "", label: "All roles" }, ...filterOptions.roles.map((role) => ({ value: role, label: role }))];
    const modelFilterOptions = [
        { value: "", label: "All models" },
        ...filterOptions.models.map((model) => ({
            value: model,
            label: model
        }))
    ];
    const promptFilterOptions = [
        { value: "", label: "All prompts" },
        ...filterOptions.prompts.map((prompt) => ({
            value: prompt,
            label: prompt
        }))
    ];
    const clearedFiltersLink = narrowed
        ? React.createElement(
              NavigationLink,
              {
                  href: evaluationsClearedHref({ tab }),
                  className: `text-xs ${ACTION_LINK_CLASS}`,
                  dataAttributes: { "data-evaluations-clear": "true" }
              },
              "Clear filters"
          )
        : null;
    const passRateValue = passRate(counts);
    const historySection =
        tab === "results"
            ? React.createElement(
                  "div",
                  { className: "flex flex-col gap-3" },
                  React.createElement(
                      "h2",
                      {
                          id: EVALUATIONS_HISTORY_ANCHOR_ID,
                          className: `${SECTION_HEADING_CLASS} scroll-mt-4`,
                          // Where every link whose destination is this table lands, and why
                          // it can take focus. `EVALUATIONS_HISTORY_ANCHOR_ID` is named by
                          // the pager's Previous/Next, the drawer's close link and the trace
                          // panel's "Back to evaluations"; the browser moves the viewport to
                          // this element and, because it is focusable, moves the keyboard
                          // there too.
                          //
                          // `tabIndex: -1` rather than a natural stop: the heading is not
                          // something an operator tabs to in order to tab onward, so a tab
                          // stop here would insert one more press between the pager and the
                          // first row for everyone. Taking focus programmatically is the
                          // only reason for it.
                          //
                          // `scroll-mt-4` is the same debt `traceSpanAnchorId`'s anchor pays.
                          // The scrollport is `<main>` -- the shell is `h-screen
                          // overflow-hidden` and never scrolls the window -- and without the
                          // margin the heading arrives flush against its top edge, its own
                          // line box shaved by the boundary rather than sitting below it.
                          tabIndex: -1
                      },
                      "Evaluation history"
                  ),
                  React.createElement<DataTableProperties<EvaluationResult>>(DataTable, {
                      // The slice, not the window. The table renders every row it is
                      // given, and handing it a full read window put a thousand rows and
                      // 25,913 nodes into one response -- 2.9MiB of markup for a page that
                      // lays out in 8ms, so all of that cost was emitting and parsing rows
                      // an operator was never going to scroll past. Every row stays
                      // reachable through the pager below.
                      data: evaluationsPageRows(evaluations, page),
                      columns,
                      keyExtractor: (evaluation: EvaluationResult) => evaluation.id,
                      emptyMessage
                  }),
                  renderPager(filters, tab, page, evaluations.length)
              )
            : React.createElement(
                  "div",
                  { className: "flex flex-col gap-6" },
                  renderComparison(
                      "Outcomes by target role",
                      // "Every retained run" was a claim about the whole store, printed
                      // beside a table of whatever the filters selected -- so
                      // `?prompt=release-notes` described 35 rows as every run the
                      // retained history holds. The set is named by the same rule the
                      // pager, the summary and the retained card already use: the view,
                      // and "retained" only when nothing has narrowed it.
                      `${comparedRuns} grouped by the agent role it evaluated. Pass rate is computed over the runs that supplied an explicit verdict.`,
                      "Target role",
                      evaluations,
                      (evaluation) => evaluation.agentRole,
                      agentDetailHref
                  ),
                  renderComparison(
                      "Outcomes by model",
                      "The same runs grouped by the model that produced them, for comparing targets rather than roles.",
                      "Model",
                      evaluations,
                      (evaluation) => evaluation.model
                  )
              );

    return React.createElement(
        PageBody,
        {
            feature: "evaluations",
            attributes: {
                "data-evaluation-pass-rate-observed": observedOutcomes > 0 ? "true" : "false",
                "data-evaluations-filtered": narrowed ? "true" : "false",
                "data-evaluations-truncated": truncated ? "true" : "false"
            }
        },
        // Whatever the URL opened -- a run, or the fact that the run it named is not
        // showable -- leads the page.
        //
        // It used to sit between the stat cards and the run history, which put the
        // filter bar, the tab nav and five stat cards above it. At 390px those cards
        // stack one per row, and the detail began 1,161px down a 900px viewport:
        // opening a run rendered a page indistinguishable from the one before it,
        // with not one pixel of the opened run on screen. That held for the click
        // too, because the navigation returns the viewport to the top.
        //
        // The drawer's design is a disclosure reached by a plain link precisely so
        // the selected run stays addressable and shareable, and that promise is only
        // kept if opening the URL actually shows the run. Leading the page is what
        // makes it true at every width and with no script at all.
        selectedEvaluation === null
            ? selection === null
                ? null
                : renderMissingResult(selection, resultCounts)
            : renderResultDetail(selectedEvaluation, nav),
        React.createElement(
            FilterBar,
            {
                label: "Evaluation filters",
                action: "/evaluations",
                // The tab travels, because a GET form rebuilds the query string from its
                // own controls and everything else in it resets. This is the same rule
                // the tab links follow in the other direction -- they carry the
                // narrowing -- and this resource's pager names the omission as the bug it
                // had twice: "a link that preserved the narrowing and dropped the
                // section, or vice versa". Measured: narrowing a comparison and applying
                // it landed the operator on Results, so the filter they chose took them
                // to a different view of the data rather than a narrower one.
                //
                // Only when it is not the default, because `tab=results` is what a plain
                // `/evaluations` already means and the rest of this module exists to
                // leave it implicit.
                preserved: tab === DEFAULT_EVALUATIONS_TAB ? [] : [{ name: "tab", value: tab }],
                submitTestId: "evaluations-apply",
                summary: resultSummary(resultCounts)
            },
            filterSelect("outcome", "Outcome:", outcomeFilterOptions, filters.outcome === "all" ? "" : filters.outcome),
            filterSelect("role", "Target role:", roleFilterOptions, filters.role),
            filterSelect("model", "Model:", modelFilterOptions, filters.model),
            filterSelect("prompt", "Prompt:", promptFilterOptions, filters.prompt),
            runTimeBound("from", "From", filters.from, filters.until),
            runTimeBound("until", "To", filters.until, filters.from)
        ),
        renderViewCaveats({
            contradictory: hasContradictoryWindow(filters) ? { from: filters.from, until: filters.until } : undefined,
            unplaceable,
            promptless,
            oldestReadAt,
            readRows: availableCount,
            storeTotal: totalCount ?? availableCount
        }),
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-3" },
            React.createElement(TabNav, {
                navLabel: "Evaluations sections",
                basePath: "/evaluations",
                tabs: EVALUATIONS_TABS,
                activeTabId: tab,
                // Filters and the page travel with the tab, so narrowing the history
                // does not throw the operator out of the comparison they were reading,
                // and the way back to Results is the page they left.
                //
                // The open trace deliberately does not. The panel renders above both
                // tabs, so carrying the span would have shown the same trace twice, and
                // the section links' rule is that one selection closes the other. It
                // also means no link on this page reaches Comparisons with a trace open:
                // switching section reads as "put the trace away and compare", and it
                // does. A URL that names both still renders both -- the panel is above
                // the tab branch, so the trace follows the operator to whichever section
                // they asked for rather than being silently dropped -- and on that state
                // the panel's own link leaves the trace without a fragment, because the
                // history heading it would have named is not on the Comparisons tab.
                hrefFor: (tabId: string) => evaluationsTabHref(filters, tabId as EvaluationsTabId, page)
            }),
            clearedFiltersLink
        ),
        React.createElement(
            StatGrid,
            { columns: 5 },
            React.createElement(StatCard, {
                title: "Retained results",
                value: retained.value,
                ...(retained.subtitle !== null && { subtitle: retained.subtitle })
            }),
            React.createElement(StatCard, { title: "Passed", value: counts.passed }),
            React.createElement(StatCard, { title: "Failed", value: counts.failed }),
            React.createElement(StatCard, {
                title: NO_VERDICT_LABEL,
                value: counts.notObserved
            }),
            React.createElement(StatCard, {
                title: "Pass Rate",
                value: passRateValue,
                subtitle: `${observedOutcomes} of ${evaluations.length} with explicit verdicts`
            })
        ),
        traceLookup ? renderTraceLookup(traceLookup, nav, spanId) : null,
        historySection
    );
}
