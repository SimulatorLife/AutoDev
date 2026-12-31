import React from "react";

import { NavigationLink } from "../navigation/NavigationLink.ts";
import { MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../ui/text-classes.ts";

export interface FacetOption<Value extends string> {
    readonly value: Value;
    readonly label: string;
    readonly count?: number | undefined;
}

export interface FacetLinksProperties<Value extends string> {
    /**
    What the choice is about, such as "Source". It is shown, and it names the group.
    */
    readonly label: string;
    readonly options: readonly FacetOption<Value>[];
    readonly selected: Value;
    /**
    The address of the same view with this value chosen. It carries every other
    filter, so choosing one facet never drops another.
    */
    readonly href: (value: Value) => string;
    readonly dataAttribute?: `data-${string}` | undefined;
}

/**
One facet of a view, as a named row of links with the chosen one marked.

Each choice is an address, so the browser's own history, reload and "open in a
new tab" work, and a read-only page can narrow without carrying a form. These
are links and not tabs: they change what the view holds, not which panel shows.
*/
export function FacetLinks<Value extends string>({ label, options, selected, href, dataAttribute }: FacetLinksProperties<Value>): React.JSX.Element {
    const labelId = React.useId();
    return React.createElement(
        "div",
        {
            role: "group",
            "aria-labelledby": labelId,
            className: "flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-border bg-surface p-1"
        },
        React.createElement("span", { id: labelId, className: `px-2 ${MUTED_META_CLASS}` }, label),
        options.map((option) => {
            const isSelected = option.value === selected;
            return React.createElement(
                NavigationLink,
                {
                    key: option.value,
                    href: href(option.value),
                    ...(dataAttribute !== undefined && { dataAttributes: { [dataAttribute]: option.value } }),
                    className: `min-w-0 wrap-anywhere rounded px-3 py-1 text-xs font-medium transition-colors ${
                        isSelected ? "bg-surface-raised text-accent" : `${MUTED_TEXT_CLASS} hover:text-fg`
                    }`,
                    // Colour alone is no way to read a selection aloud.
                    ...(isSelected && { "aria-current": "true" as const })
                },
                option.count === undefined ? option.label : `${option.label} ${option.count}`
            );
        })
    );
}
