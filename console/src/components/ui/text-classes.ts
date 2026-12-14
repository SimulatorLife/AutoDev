/**
The one owner of the Console's shared text treatments.

Each of these four strings was being written out across the feature views --
15, 27, 7 and 6 times respectively -- and the two most common had already been
pulled into module constants twice, under different names, in different files:
`FG_MUTED_TEXT_CLASS` in the tool detail view and `STATUS_HELP_CLASS` in the
MCP detail view, both equal to `text-xs text-fg-muted`. Three names for one
literal is the shape of the problem. A caller needing muted small text either
retyped it or guessed which local name to reuse, so one grey caption ended up
written a dozen ways and no reader could tell which of them was canonical.

The names are by role rather than by size, because the role is what a caller
actually knows before reaching for a style: MUTED_TEXT is the colour alone,
MUTED_META is a small caption under a value, MUTED_BODY is a muted sentence,
and SECTION_LABEL is the uppercase heading above a group.

This is deliberately type treatment only. Colour lives in the semantic theme
in `app/globals.css`, and spacing and layout belong with the primitives in
`components/`, so a caller that needs a different weight, colour or truncation
still writes those inline next to one of these rather than gaining a constant
nobody else needed.
*/
export const MUTED_TEXT_CLASS = "text-fg-muted";

export const MUTED_META_CLASS = "text-xs text-fg-muted";

export const MUTED_BODY_CLASS = "text-sm text-fg-muted";

export const SECTION_LABEL_CLASS = "text-xs uppercase tracking-wider text-fg-muted";

/**
The monospace family.

Most of the Console's values are canonical names rather than prose -- an
agent role, a model id, a revision, a path, a cardinality -- and those want
a different treatment from the muted copy above. They were unowned while the
four non-monospace treatments were consolidated, so they accumulated their
own drift: the caption existed as both `font-mono text-xs text-fg-muted` and
`text-xs text-fg-muted font-mono` in three views each, which reads as two
deliberate treatments rather than one written twice.

Named by role, following the same convention as above:

- `MONO_ID` is the row's primary identifier -- the thing the row *is*.
- `MONO_VALUE` is a machine value inside a cell that has a label elsewhere:
  a duration, a cardinality, a model id.
- `MONO_META` is the monospace sibling of `MUTED_META`: a de-emphasised
  caption such as a timestamp or a path.

Token order is fixed and identical across all three. It does not change which
rule wins -- Tailwind resolves same-property utilities by stylesheet order,
not attribute order -- but a diff between two pages should not turn on
whether someone happened to type the font first.
*/
/**
`MONO_ID` is the only one of the three that carries a weight, and it is
spelled `font-semibold`. It was `text-semibold`, which is not a Tailwind
class at all -- the font-weight scale is `font-*` -- so it emitted no rule and
the identifier rendered at whatever weight it inherited, across all five call
sites. The weight is what separates this role from its two siblings: they are
de-emphasised by colour (`text-fg-secondary`, `text-fg-muted`) where this one
is the row's subject at `text-fg`, and without the weight the three differed
only in greyness.
*/
export const MONO_ID_CLASS = "font-mono font-semibold text-fg";

export const MONO_VALUE_CLASS = "font-mono text-xs text-fg-secondary";

export const MONO_META_CLASS = "font-mono text-xs text-fg-muted";

/**
A number in a dense surface: a CLI version, a count, a cardinality.

These are the values an operator reads by comparing rather than by reading --
two providers' versions, two models' request counts -- so they need the
figures to line up in a column. `tabular-nums` gives every digit the same
width, which is what makes a column of numbers scannable; without it the
values shift as the digits change and the eye loses its place.

It is deliberately *not* monospaced: these are numbers, not identifiers, and
the monospace family is reserved for the canonical names a machine owns. The
size and the colour are the value treatment the rest of the Console uses for
a secondary reading.
*/
export const NUMERIC_VALUE_CLASS = "text-xs text-fg-secondary tabular-nums";

/**
The row's identifier as the link that opens it.

`MONO_ID_CLASS` plus the two things that make it a link rather than a label:
it occupies its own block so long identifiers can wrap, and it changes colour on
hover so it reads as clickable. The list views for tools and MCP servers
carried the whole eight-token string spelled out, which meant the definition
of "the thing you click to open a row" lived in whichever file was edited
last.

Built from `MONO_ID_CLASS` rather than restated, because it is the same role:
the identifier is the row's subject on `/permissions` and `/workspaces` too,
where it is not a link. The extra tokens conflict with nothing in the base --
display, overflow, and a hover colour beside font family, weight, and colour.
*/
/**
The Console's link treatment for a named entity — a provider, model, agent,
prompt or server an operator can open.

This is the same interactive role everywhere it appears: the thing in a cell
that leads to that thing's own page. It had two live treatments. `/agents` and
`/prompts` signalled the link by underlining on hover; `/mcps` and `/tools`
signalled it by shifting to the accent colour; `/github`'s provider summary
had already done both. So the same gesture meant three different things
depending on which page the operator had come from.

Both signals, not a choice between them: the underline is the one that works
without perceiving the hue shift, and the colour is what ties the link to the
rest of the Console's accent vocabulary. `Chip` has carried exactly this pair
all along, which is what settled it.

The entity link rests in the colour it was written in and lights up in the
accent on hover; the action link is the one that rests in the accent. That
difference is the only thing that tells an operator "this name opens that
thing" apart from "this control leaves here", so the entity link must not
carry a resting colour of its own — and it must not be composed with one
either. `MONO_ID_CLASS` says `text-fg`, `Chip`'s tone says
`text-fg-secondary`, and an accent at rest would put two utilities for one
property in the same class string, where the stylesheet decides the winner
rather than the author.

Callers compose this with whatever typeface and size the surrounding column
uses — a mono identifier in a dense table, the body face where the name is
also prose. What they do not do is choose their own hover.
*/
export const ENTITY_LINK_CLASS = "underline-offset-4 hover:text-accent hover:underline";

export const MONO_ID_LINK_CLASS =
    // `min-h-6` for the same reason `Chip` carries it on its anchor: this class is
    // only ever a link, so the target-size floor belongs to it rather than to
    // `MONO_ID_CLASS`, which the non-link `/permissions` and `/workspaces` rows
    // share. As composed the link was 20px tall -- 18px of line box and a 1px
    // border each side -- against a 24px minimum, with adjacent rows close enough
    // that the spacing exception did not cover it. The row is already far taller
    // than 24px, so nothing on the page moves.
    `${MONO_ID_CLASS} block min-h-6 whitespace-normal wrap-anywhere ${ENTITY_LINK_CLASS}`;

/**
The Console's link treatment for an action — a way out of the current view or
a control that changes it: "Back to evaluations", "View trace", "Clear
filters", a page step, the breadcrumb trail.

This is the second link role and it is not the entity link. The distinction is
what the link *is*, and it is visible before you hover: an entity link is a
name in the `text-fg` that lights up as accent on hover, an action link is
already accent at rest and only underlines on hover. Both underline at the
same offset, so the two read as siblings rather than as two vocabularies.

There is deliberately no colour half here. `ENTITY_LINK_CLASS` gets
`hover:text-accent` because it rests in `text-fg` and has somewhere to go; this
one is already there, and `hover:text-accent` over `text-accent` renders as
nothing at all. The underline is the whole signal, which is why the role is
written as two tokens and not as a cut-down copy of the other constant.

It was spelled nineteen ways across eight files -- `font-mono` before
`text-xs` in one and after it in another, one string with a trailing space,
one whose tokens ran the other way round -- so two adjacent links could carry
the same treatment with different markup, and nothing said which was canonical.
Three of them also carried a `hover:brightness-110` that the other twenty-six
did not. Underline alone is the signal the majority already used, and a
brightness bump on top of it is not information an operator can act on, so
that one was dropped rather than spread.
*/
export const ACTION_LINK_CLASS = "text-accent underline-offset-4 hover:underline";

/**
The marker for text the Console quotes rather than renders.

The Console renders values in its own words and its own forms: a moment is
a date with its clock and its zone, a state is a word, a count is a number
the page can vouch for. It also shows, in a handful of places, the machine's
own record -- the bytes a service recorded, the token it stored, the line
it wrote. That text is quoted, not rendered: it is shown as it was
recorded, because a record the Console reformatted is no longer the record.

A recorded value can therefore hold a moment in the wire's spelling, and
that is not the Console answering "when did this happen" in a second
voice. The two are different acts, and a check that reads the rendered
text cannot tell them apart unless the page says which one it is showing.

The marker is how the page says so. A region carrying it holds the
service's own words; the Console's checks leave it alone, and the operator
still sees it in the page's own form everywhere else.
*/
export const VERBATIM_DATA_ATTRIBUTE = "data-verbatim" as const;

/**
The value that marks a region as the service's own words.
*/
export const VERBATIM_DATA_VALUE = "true" as const;
