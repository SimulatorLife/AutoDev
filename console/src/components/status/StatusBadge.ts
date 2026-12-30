import type { UsageTraceStatus } from "@simulatorlife/autodev-core";
import React from "react";

import { MUTED_TEXT_CLASS } from "../ui/text-classes.ts";
import { ACCENT_TONE_CLASS, ERROR_TONE_CLASS, NEUTRAL_TONE_CLASS, SUCCESS_TONE_CLASS, WARNING_TONE_CLASS } from "../ui/tones.ts";

export type StatusBadgeVariant =
    "configured" | "valid" | "invalid" | "ready" | "unavailable" | "converged" | "pending" | "error" | "not-observed" | "enabled" | "disabled";

/**
A status the badge can be handed.

The union above is the Console's own vocabulary: the states it has decided a
word and a tone for. A status can also arrive from a service that has grown
a state the Console has not been taught, and the badge must still be able to
render it -- a badge that renders no word says nothing at all, which is a
different claim from the one the service made.

`(string & {})` keeps the union's members in an editor's completion list
while still accepting any other string. It is the shape the repository
already uses for an open union (`AgentRole`).
*/
export type StatusBadgeStatus = StatusBadgeVariant | (string & {});

export interface StatusBadgeProperties {
    readonly status: StatusBadgeStatus;
    readonly label?: string;
    /**
  Extra explanation revealed on hover, for a verbose state behind a short label.
  */
    readonly title?: string | undefined;
    /**
  A control that belongs to this status -- such as re-checking a provider's
  live verdict -- drawn inside the badge after the word, so the action reads
  as part of the verdict it acts on.
  
  The control keeps its own size while the badge's label wraps if necessary.
  */
    readonly action?: React.ReactNode;
}

/**
Semantic style for every status variant, expressed purely in terms of the
Console's dark-only semantic tokens (accent/success/warning/error/neutral)
defined in app/globals.css. No raw Tailwind palette utility is used here:

- configured, pending: accent (an assigned/active value awaiting or
  reflecting an operator decision; not itself a correctness claim).
- enabled: success (the operator's own decision, in force).
- disabled: warning (a decision that keeps the resource out of use; this is
  the tone the chip already wore for a disabled target, and the cue shape
  keeps it apart from a genuinely unavailable source).
- valid, ready, converged: success (explicitly observed correct/healthy
  state).
- unavailable: warning (a known, non-fatal gap in observed state).
- invalid, error: error (an explicitly observed failure/incorrect state).
- not-observed: neutral (missing evidence; never implied as success).
*/
const BADGE_STYLES: Record<StatusBadgeVariant, string> = {
    configured: ACCENT_TONE_CLASS,
    valid: SUCCESS_TONE_CLASS,
    invalid: ERROR_TONE_CLASS,
    ready: SUCCESS_TONE_CLASS,
    unavailable: WARNING_TONE_CLASS,
    converged: SUCCESS_TONE_CLASS,
    pending: ACCENT_TONE_CLASS,
    error: ERROR_TONE_CLASS,
    "not-observed": NEUTRAL_TONE_CLASS,
    enabled: SUCCESS_TONE_CLASS,
    disabled: WARNING_TONE_CLASS
};

const DEFAULT_STYLE = NEUTRAL_TONE_CLASS;

/**
The Console's word for missing evidence.

"Not observed" is the product's load-bearing string: it is the answer the
Console gives when configuration exists but nothing has reported back, and
the target state requires exactly this vocabulary rather than any friendly
synonym. It was declared as a local `const NOT_OBSERVED_LABEL` in eight
feature files, which means the one word that must never drift is the word
most likely to: a view can say "Unknown" or "Unavailable" beside a badge
that says "Not observed", and the page then appears to contradict itself
about whether evidence is missing or actively wrong.

It lives beside `StatusBadge` rather than in a text-treatment module because
it is a state, not a style: it is what `StatusBadge` renders for
`not-observed`, and the label and the variant are two spellings of one fact.
*/
export const NOT_OBSERVED_LABEL = "Not observed";

/**
The variant that encodes "nothing reported back".

This is the same defect the label above already had, one layer over, and it
was never collected. `NOT_OBSERVED_LABEL` was declared locally in eight
feature files before it moved here; the variant beside it was declared
locally in seven more -- `as const` in four of them, unannotated in three --
and written as a bare `"not-observed"` literal at six further call sites, in
files that import `NOT_OBSERVED_LABEL` from this module but not the variant
that decides what it renders. The one export in the tree sat in
`features/memory/memory-status.ts`, so the shared component's own closed
union was declared in a memory feature.

Nothing was misspelled while it stood, and that is not the argument for
leaving it: `status` is typed `StatusBadgeVariant`, so the compiler catches a
wrong key and the value could not drift silently. What it could do was make
the union thirteen spellings wide, so the day `not-observed` needs a tone of
its own or the key is renamed, thirteen edits across seven files stand between
the change and the component -- six of them bare literals that a grep for
`NOT_OBSERVED_STATUS` does not find. `satisfies` keeps the literal type for
callers that compare against it while still checking the key against the
union, so the constant cannot drift from the table it indexes.
*/
export const NOT_OBSERVED_STATUS = "not-observed" satisfies StatusBadgeVariant;

/**
What the Console renders in a value slot that has no evidence.

A muted en dash, so an unobserved value reads as an empty cell rather than a
loud phrase repeated across every table and grid. The meaning is not lost:
`NOT_OBSERVED_LABEL` stays its hover title and its screen-reader text, so
the dash is never a bare shape, and `data-not-observed` marks it for tests
and tooling. Use `NOT_OBSERVED_LABEL` only where a plain string is required
(a `<select>` option, an attribute, an accessible name).
*/
const EN_DASH = "\u{2013}";

export const NOT_OBSERVED_VALUE: React.ReactElement = React.createElement(
    "span",
    { className: MUTED_TEXT_CLASS, title: NOT_OBSERVED_LABEL, "data-not-observed": "true" },
    React.createElement("span", { "aria-hidden": "true" }, EN_DASH),
    React.createElement("span", { className: "sr-only" }, NOT_OBSERVED_LABEL)
);

/**
The node a value slot renders for a value.

Formatters across the Console return the plain string `NOT_OBSERVED_LABEL`
for an absent measurement, because their results also feed attributes,
options and composed sentences. The shared value slots (`StatCard`,
`DetailValue`, `FieldBox`, `DataTable` cells) pass what they render through
here, so a value that is exactly the missing-evidence word shows as the
muted placeholder everywhere, while a sentence that merely mentions it is
left as written.
*/
export function presentValue(value: React.ReactNode): React.ReactNode {
    return value === NOT_OBSERVED_LABEL ? NOT_OBSERVED_VALUE : value;
}

/**
The word each variant renders when the caller supplies no `label` of its own.

This used to be derived from the variant key at render time
(`status.charAt(0).toUpperCase() + status.slice(1)`), which silently made the
spelling of a status a property of the *call site*. `not-observed` is the only
hyphenated variant, so that one expression rendered "Not observed" wherever a
view remembered to pass `NOT_OBSERVED_LABEL` and "Not-observed" everywhere
else — the same drift the constant above exists to prevent, reintroduced one
layer down by the default it was supposed to be safe behind. Two spellings of
the product's load-bearing word were both live on `/agents` at once.

A `Record` over the variant union also makes the table exhaustive: adding a
variant without deciding its word is a typecheck failure rather than a
surprise on a page.
*/
const VARIANT_LABEL: Record<StatusBadgeVariant, string> = {
    configured: "Configured",
    valid: "Valid",
    invalid: "Invalid",
    ready: "Ready",
    unavailable: "Unavailable",
    converged: "Converged",
    pending: "Pending",
    error: "Error",
    "not-observed": NOT_OBSERVED_LABEL,
    enabled: "Enabled",
    disabled: "Disabled"
};

/**
The separators a status key may carry between its words.
*/
const STATUS_WORD_SEPARATOR = /[-_\s]+/u;

/**
The word a status the Console has no variant for is spoken with.

"idle" is spoken "Idle". The Console has no tone for a state it has not been
taught, and it must not borrow one -- a badge painted success would be a
claim the Console cannot make. But it can say what the service said, and a
service that names a state is evidence of that state.
*/
function spokenStatus(status: string): string {
    const words = status.split(STATUS_WORD_SEPARATOR).filter((word) => word.length > 0);
    const [first, ...rest] = words;
    if (first === undefined) return "";
    return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(" ");
}

/**
The word a badge renders for a status.

A known variant has a word of its own, and the table above is exhaustive over
them, so adding a variant without deciding its word is still a typecheck
failure. A status the Console has no variant for is spoken from its own key:
the badge must never render an empty label, because a badge with no word is a
shape with no meaning -- the operator sees a dot and cannot tell a state from
a rendering that failed, and a screen reader is told nothing at all. A status
that names nothing at all is the Console's own word for evidence it does not
have.
*/
export function statusBadgeLabel(status: StatusBadgeStatus): string {
    const known = VARIANT_LABEL[status as StatusBadgeVariant];
    if (known !== undefined) return known;
    const spoken = spokenStatus(status);
    return spoken === "" ? NOT_OBSERVED_LABEL : spoken;
}

/**
The shape a status carries when it is drawn as a mark instead of a word.

A compact chip has no room for the word that names its state, so the mark is
the whole of the state it shows. The shape says it without colour or hover.
*/
type StatusCueShape = "disc" | "square" | "ring" | "frame" | "triangle" | "dash";

const STATUS_CUE_SHAPE_CLASS: Record<StatusCueShape, string> = {
    disc: "h-1.5 w-1.5 rounded-full",
    dash: "h-[2px] w-1.5 rounded-full",
    square: "h-1.5 w-1.5 rounded-[1px]",
    ring: "h-2 w-2 rounded-full border-2",
    frame: "h-2 w-2 rounded-[1px] border-2",
    triangle: "h-0 w-0 border-b-[5px] border-l-[3px] border-r-[3px] border-l-transparent border-r-transparent"
};

/**
The shape and tone each status is drawn with.

States that make the same claim share a mark; states that mean different
things differ in shape, including the pairs that share a tone.
*/
const OBSERVED_GOOD_CUE = { shape: "disc", tone: "bg-success" } as const;
const OBSERVED_BAD_CUE = { shape: "square", tone: "bg-error" } as const;
const ASSIGNED_CUE = { shape: "dash", tone: "bg-accent" } as const;
const STATUS_CUE: Record<StatusBadgeVariant, { readonly shape: StatusCueShape; readonly tone: string }> = {
    configured: ASSIGNED_CUE,
    valid: OBSERVED_GOOD_CUE,
    ready: OBSERVED_GOOD_CUE,
    converged: OBSERVED_GOOD_CUE,
    enabled: OBSERVED_GOOD_CUE,
    pending: ASSIGNED_CUE,
    invalid: OBSERVED_BAD_CUE,
    error: OBSERVED_BAD_CUE,
    disabled: { shape: "ring", tone: "border-warning" },
    unavailable: { shape: "triangle", tone: "border-b-warning" },
    "not-observed": { shape: "frame", tone: "border-neutral" }
};

export interface StatusDotProperties {
    readonly status: StatusBadgeStatus;
    /**
  Accessible description of what the dot means, e.g. "Enabled".
  */
    readonly label: string;
}

/**
A status rendered as a mark instead of a word, for dense rows where
repeating "Enabled" beside every item triples the row height. The label stays
available to assistive technology and as a hover title, so compactness never
costs the state, and the mark carries the state in its shape as well as its
colour, so a reader who cannot see the colour is not left with nothing.
*/
export function StatusDot({ status, label }: StatusDotProperties): React.JSX.Element {
    const { shape, tone } = STATUS_CUE[status as StatusBadgeVariant] ?? STATUS_CUE["not-observed"];
    return React.createElement("span", {
        className: `inline-block shrink-0 ${STATUS_CUE_SHAPE_CLASS[shape]} ${tone}`,
        title: label,
        role: "img",
        "aria-label": label,
        "data-status": status,
        "data-status-cue": shape
    });
}

export interface LiveDotProperties {
    readonly className?: string | undefined;
}

/**
A decorative dot for a live state.

The icon set is a stroke set, so a dot drawn on that grid would be a ring
rather than a mark, and a filled glyph borrowed from a font would be exactly
the thing this product does not do. The Console's own answer is a CSS circle
-- the same shape `StatusDot` draws -- minus the announcement: this dot sits
beside a word that already says what it means ("Following live"), so naming
it would only repeat it.
*/
export function LiveDot({ className }: LiveDotProperties): React.JSX.Element {
    return React.createElement("span", {
        className: `inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-accent${className === undefined ? "" : ` ${className}`}`,
        "aria-hidden": "true"
    });
}

export function StatusBadge({ status, label, title, action }: StatusBadgeProperties): React.JSX.Element {
    const style = BADGE_STYLES[status as StatusBadgeVariant] ?? DEFAULT_STYLE;
    const displayLabel = label ?? statusBadgeLabel(status);

    return React.createElement(
        "span",
        {
            // Keep the full status visible, including in narrow columns.
            className: `inline-flex w-fit max-w-full items-center whitespace-normal px-2.5 py-0.5 rounded-full text-xs font-medium border ${style}`,
            "data-status": status,
            // A caller may pass a longer explanation than the visible label.
            title: title ?? displayLabel
        },
        React.createElement("span", {
            className: "w-1.5 h-1.5 shrink-0 rounded-full bg-current mr-1.5 opacity-80"
        }),
        React.createElement("span", { className: "min-w-0 wrap-anywhere" }, displayLabel),
        ...(action === undefined ? [] : [action])
    );
}

export function TraceStatus({ statusCode }: { readonly statusCode: UsageTraceStatus }): React.JSX.Element {
    const className = statusCode === "ERROR" ? "text-error" : statusCode === "OK" ? "text-success" : "text-fg-secondary";
    return React.createElement(
        "span",
        {
            className: `font-mono text-xs ${className}`,
            "data-trace-status": statusCode
        },
        statusCode === "UNSET" ? "Unset" : statusCode
    );
}
