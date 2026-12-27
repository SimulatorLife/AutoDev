import React from "react";

import { EMPTY_INLINE_CLASS, EmptyState } from "../status/EmptyState.ts";

/**
Console horizontal bar chart.

The target state requires a charts primitive and says charts belong on
usage, history and observability surfaces. This chart needs no client island:
the server can render its values and proportional bar geometry directly.

The bars are elements rather than SVG paths, which is what makes that
possible: the value encoding is a percentage width, and the label and the
value stay real text — selectable, translatable, and readable by assistive
technology in order, instead of being geometry a screen reader has to be told
about. The list is the chart's own semantics; the bar is the shape on top of
it, so no `role="img"` summary is needed and nothing is hidden behind an
accessible name.

The bar width is the one length here that cannot be a Tailwind class, because
it comes from the data. It is written as an inline percentage style, the same
way `DataTable` writes a column's resolved weight.
*/

export interface BarChartDatum {
    /**
  Dimension value, already rendered for display (e.g. "Not attributed").
  */
    readonly label: string;
    /**
  Optional interactive label when the dimension is itself an instant.
  */
    readonly displayLabel?: React.ReactNode | undefined;
    /**
  Drives the bar length. Never used as a label — the label is `label`.
  */
    readonly value: number;
    /**
  Pre-formatted so the caller's own formatting rules stay authoritative.
  */
    readonly valueText: string;
}

export interface BarChartProperties {
    /**
  `null` means the source was not observed, which is different from "observed
  and empty". The two never collapse into an empty chart, because an empty
  chart reads as a measurement of zero.
  */
    readonly data: readonly BarChartDatum[] | null;
    readonly label: string;
    readonly notObservedMessage: string;
    readonly emptyMessage: string;
    /**
  Bar fill, e.g. `bg-chart-1`. One series, so one colour for every bar.
  */
    readonly barClass: string;
    /**
  Applied to the value text; defaults to the foreground token.
  */
    readonly valueClass?: string | undefined;
}

/**
Below this share of the chart maximum, a proportional bar may not be visible on
a narrow track. Keep its exact width and show a separate marker for the
nonzero value.
*/
const BELOW_SCALE_MARKER_THRESHOLD_PERCENT = 1.5;

/**
The chart palette, named once for every chart in the Console.

Each series pairs a bar fill with the matching value text colour, both from
the theme's `--color-chart-*` tokens. A colour is a property of the series,
not of one chart: the third series is the same colour on every usage and
diagnostics page, and a reader who learns that once should not have to
re-learn it from a literal each page spelled out for itself.
*/
export const CHART_PALETTE = {
    series1: { bar: "bg-chart-1", value: "text-chart-1" },
    series2: { bar: "bg-chart-2", value: "text-chart-2" },
    series3: { bar: "bg-chart-3", value: "text-chart-3" },
    series4: { bar: "bg-chart-4", value: "text-chart-4" },
    series5: { bar: "bg-chart-5", value: "text-chart-5" }
} as const;

export function BarChart({ data, label, notObservedMessage, emptyMessage, barClass, valueClass = "text-fg" }: BarChartProperties): React.JSX.Element {
    // Unobserved and empty are different facts, so they keep different
    // components -- but they occupy the same slot in the same panel, so they
    // share one treatment. A reader comparing two charts should not be able to
    // tell from the typography alone that one source is missing and the other
    // reported nothing; the words say which, and only the words do.
    if (data === null) {
        return React.createElement("p", { className: EMPTY_INLINE_CLASS }, notObservedMessage);
    }
    if (data.length === 0) {
        return React.createElement(EmptyState, {
            message: emptyMessage,
            variant: "inline"
        });
    }

    // The longest positive value is the axis maximum. Nonpositive inputs keep
    // zero geometry; positive values retain their exact proportion of that axis.
    const max = data.reduce((highest, item) => Math.max(highest, item.value), 0);
    const scale = (value: number): number => (value <= 0 || max <= 0 ? 0 : (value / max) * 100);
    const belowScaleDescription = ` (nonzero, below ${String(BELOW_SCALE_MARKER_THRESHOLD_PERCENT)}% of chart maximum)`;

    const bars = data.map((item) => {
        const widthPercent = scale(item.value);
        const width = `${widthPercent}%`;
        const hasBelowScaleMarker = item.value > 0 && widthPercent < BELOW_SCALE_MARKER_THRESHOLD_PERCENT;
        const belowScaleMarker = hasBelowScaleMarker
            ? React.createElement("span", {
                  className: `absolute left-0 top-1/2 h-1 w-1 -translate-y-1/2 rounded-full ${barClass}`,
                  "aria-hidden": true,
                  "data-bar-value-marker": "below-scale"
              })
            : null;
        const accessibleScaleNote = hasBelowScaleMarker ? React.createElement("span", { className: "sr-only" }, belowScaleDescription) : null;
        const displayedValue = React.createElement(React.Fragment, null, item.valueText, accessibleScaleNote);
        return React.createElement(
            "li",
            {
                key: item.label,
                // Share the chart's tracks so labels and bar scales stay aligned.
                className: "col-span-3 grid grid-cols-subgrid items-center text-xs"
            },
            React.createElement(
                "span",
                {
                    // Wrap only when the available label track cannot fit the value.
                    className: "min-w-0 wrap-anywhere font-mono text-fg"
                },
                item.displayLabel ?? item.label
            ),
            React.createElement(
                "span",
                {
                    className: "relative h-2 overflow-hidden rounded-sm bg-surface-raised",
                    "aria-hidden": true
                },
                React.createElement("span", {
                    className: `block h-full rounded-sm ${barClass}`,
                    style: { width }
                }),
                belowScaleMarker
            ),
            React.createElement(
                "span",
                {
                    className: `text-right tabular-nums font-semibold ${valueClass}`
                },
                displayedValue
            )
        );
    });
    // Size labels to their content, reserving room for bars and values even
    // in narrow panels. A shared flexible bar track uses the remaining width.
    return React.createElement(
        "ul",
        { className: "grid grid-cols-[fit-content(55%)_minmax(0,1fr)_max-content] gap-x-3 gap-y-1.5", "aria-label": label },
        ...bars
    );
}
