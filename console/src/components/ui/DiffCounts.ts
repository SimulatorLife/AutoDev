/**
The Console's diff-count vocabulary.

A count of added or removed lines is not the same kind of number as a count of
sessions or requests: it carries a direction. Git has coloured that direction
for as long as it has had a diff -- green for what a change added, red for what
it removed -- and an operator reading a diff knows the colours without being
told. The Console showed the same numbers in the same neutral text, so a file
breakdown read as four unrelated digits and the operator had to compare them
against the card's title to know which was which.

This module owns that vocabulary once: the tone a diff meaning wears, the sign
that meaning is written with, and the component that renders a count in it.
Every surface that shows file or line telemetry -- the change attribution
panel's breakdown, its line totals, its lineage rows and its evidence table,
and the Usage page's git change cards -- renders them through here, so two
panels showing the same evidence cannot drift into different colours.

The tones are the Console's own diff tokens rather than raw palette values or
the status palette: an addition is `text-diff-added`, a removal is
`text-diff-removed`, a modification is `text-diff-modified` and a rename is
`text-diff-renamed`. A diff's direction is not a status -- a removed line is
not an error -- and the status colours are too pale to read as a diff's red
and green. The sign belongs to the tone rather than to the call site, so a
count cannot claim to be an addition while wearing the colour of a removal --
the two are one decision, made once, here.

Colour is never the only signal. The sign is in the text, so the meaning
survives a monochrome display and a screen reader that never sees the colour,
and the label a call site can attach says in words what the sign abbreviates.
*/

import React from "react";

/**
The meaning a diff count carries.
*/
export type DiffTone = "added" | "removed" | "modified" | "renamed";

/**
The colour each diff meaning wears.
*/
const DIFF_TONE_CLASS = {
    added: "text-diff-added",
    removed: "text-diff-removed",
    modified: "text-diff-modified",
    renamed: "text-diff-renamed"
} as const;

/**
The sign each diff meaning is written with.

These are the marks the Console's file breakdown already used: an addition is
`+`, a modification `~`, a removal `-`, and a rename `R` -- the same `R` git
writes for a renamed path.
*/
const DIFF_TONE_SIGN = {
    added: "+",
    removed: "-",
    modified: "~",
    renamed: "R"
} as const;

const COUNT_FORMATTER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/**
One count in a diff.
*/
export interface DiffCountPart {
    /**
  The count itself.
  */
    readonly value: number;
    /**
  What the count means, which is also the colour and the sign it wears.
  */
    readonly tone: DiffTone;
    /**
  What the count means in words, shown as the count's title.

  A sign abbreviates -- `R` says a file was renamed, not how many -- so the
  label is what says it out loud for the operator who hovers, and for the
  screen reader that reads the title.
  */
    readonly label?: string | undefined;
}

/**
A run of diff counts.
*/
export interface DiffCountsProperties {
    /**
  The counts, in the order they are shown.
  */
    readonly parts: readonly DiffCountPart[];
    /**
  What stands between two counts.
  */
    readonly separator?: string | undefined;
}

/**
A run of diff counts, each in the colour its meaning wears.
*/
export function DiffCounts({ parts, separator = " " }: DiffCountsProperties): React.JSX.Element {
    const children: React.ReactNode[] = [];
    for (const [index, part] of parts.entries()) {
        if (index > 0) children.push(separator);
        children.push(
            React.createElement(
                "span",
                {
                    key: `${part.tone}-${index}`,
                    className: DIFF_TONE_CLASS[part.tone],
                    ...(part.label !== undefined && { title: part.label })
                },
                `${DIFF_TONE_SIGN[part.tone]}${COUNT_FORMATTER.format(part.value)}`
            )
        );
    }
    return React.createElement("span", null, children);
}
