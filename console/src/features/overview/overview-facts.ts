import React from "react";

import { NESTED_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NOT_OBSERVED_LABEL, presentValue } from "../../components/status/StatusBadge.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

const h = React.createElement;

export const FACT_GRID_CLASS = "grid list-none grid-cols-1 gap-3 p-0 m-0 sm:grid-cols-3 xl:grid-cols-6";
export const WARNING_CLASS = "text-sm text-warning";

/**
An observed count, or the unobserved label: never a defaulted zero.
*/
export function count(value: number | null | undefined): string {
    return value === null || value === undefined ? NOT_OBSERVED_LABEL : value.toLocaleString("en-US");
}

export function fact(label: string, value: string, note?: string): React.JSX.Element {
    return h(
        "div",
        { key: label, className: `${NESTED_PANEL_CLASS} min-w-0` },
        h("dt", { className: MUTED_META_CLASS }, label),
        // A fact grid is a value slot, so an unobserved fact is the shared
        // placeholder rather than the word repeated across the grid.
        h("dd", { className: "m-0 mt-1 text-lg font-semibold tabular-nums text-fg" }, presentValue(value)),
        note === undefined ? null : h("p", { className: `${MUTED_META_CLASS} mt-1 break-words` }, note)
    );
}

export function facts(items: readonly React.JSX.Element[]): React.JSX.Element {
    return h("dl", { className: FACT_GRID_CLASS }, items);
}
