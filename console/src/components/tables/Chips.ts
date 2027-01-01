import React from "react";

import { NavigationLink } from "../navigation/NavigationLink.ts";
import { type StatusBadgeVariant, StatusDot } from "../status/StatusBadge.ts";
import { TAG_SHAPE } from "../status/Tag.ts";
import { ENTITY_LINK_CLASS, MUTED_META_CLASS } from "../ui/text-classes.ts";
/**
Shared presentation primitives for the repeated "a cell holds a list of
short labels" pattern (role assignments, MCP servers, tier priorities).

These exist so every table renders such a list the same way: chips laid out
inline and wrapped between items, never one per line. A vertical stack
triples row height and destroys the density an operator table depends on.
*/

/**
The colour and typography half of `CHIP_CLASS`.

`Tag` already applies `TAG_SHAPE`, so handing it these three utilities renders
exactly `CHIP_CLASS` -- which is why so many `Tag` call sites used to spell
the trio out by hand: they were reconstructing `CHIP_CLASS` around a shape
they were never asked for. Naming it states the relationship, so a chip that
changes colour changes in one place instead of at every site that copied the
three utilities.

Typography rides along here because `Tag` documents colour *and* typography as
the caller's to set; `font-mono` appended by a caller composes with this
without conflicting, since these set border colour, background, and text
colour only.
*/
export const CHIP_TONE_CLASS = "border-border-strong bg-surface-raised text-fg-secondary";

export const CHIP_CLASS = `${TAG_SHAPE} ${CHIP_TONE_CLASS}`;

export interface ChipProperties {
    /**
  Supplied as `React.createElement`'s child argument, so it stays optional
  here for the type checker as well as for JSX.
  */
    readonly children?: React.ReactNode;
    /**
  Render the chip as a link when the item leads somewhere.
  */
    readonly href?: string | undefined;
    /**
  Overrides the hover text. Plain text chips default to their visible label.
  */
    readonly label?: string | undefined;
    readonly className?: string | undefined;
}

export function Chip({ children, href, label, className }: ChipProperties): React.JSX.Element {
    const classes = `${CHIP_CLASS}${className === undefined ? "" : ` ${className}`}`;
    // Only a plain string provides an unambiguous default title.
    const text = typeof children === "string" ? children : undefined;
    const title = label ?? text;
    if (href !== undefined) {
        return React.createElement(
            NavigationLink,
            {
                href,
                // `min-h-6` is on the anchor and not on `TAG_SHAPE`, because 2.5.8 is a
                // rule about *targets*, not about how a chip looks. The span below is not
                // focusable and is not measured by it, so giving the shape a minimum
                // height would add two pixels to every non-interactive chip on every
                // page to fix nothing. The anchor is 22px tall as `TAG_SHAPE` composes
                // it -- 16px of line box, 2px of padding each side, 1px of border each
                // side -- and the surrounding chips are close enough that the criterion's
                // spacing exception does not cover the shortfall, so a link chip was 2px
                // under the 24px minimum on `/tools`, `/prompts` and `/agents`.
                //
                // A minimum rather than more padding: a chip carrying a longer value
                // still grows past it instead of being squeezed to a fixed height.
                // A chip that links names an entity, so it takes the entity link's own
                // treatment rather than restating the pair — that string was the last
                // hand-copy of `ENTITY_LINK_CLASS` in the Console.
                className: `${classes} min-h-6 ${ENTITY_LINK_CLASS}`,
                // `aria-label` only when it says something the text does not; a link
                // whose text is already the label must not have its name replaced.
                ...(label !== undefined && { "aria-label": label }),
                ...(title !== undefined && { title })
            },
            children
        );
    }
    return React.createElement("span", { className: classes, ...(title !== undefined && { title }) }, children);
}

export interface StatusChipProperties {
    readonly status: StatusBadgeVariant;
    /**
  What the dot means, e.g. "Enabled". Read by assistive tech and on hover.
  */
    readonly stateLabel: string;
    /**
  The name being chipped, e.g. `codexcli`.
  */
    readonly label: string;
    /**
  Optional hover text describing both the identifier and its status.
  */
    readonly title?: string | undefined;
    readonly href?: string | undefined;
    readonly className?: string | undefined;
}

/**
A chip carrying a status mark instead of a spelled-out state.

The suffix costs the column more than the name does: `antigravity-cli:
enabled` is a 175px chip where `antigravity-cli` with a mark is 112px, and on
`/mcps`'s Overrides column that difference was the whole reason every
override read `codex…`. The same shape was already hand-written on
`/agents`'s provider summary, which is why this is one component rather than
the third copy of the same `<Chip><StatusDot/>name</Chip>`.

The mark draws the state's shape as well as its colour, so the state reads in
grayscale and without a hover; its label is what assistive technology reads.
*/
export function StatusChip({ status, stateLabel, label, title, href, className }: StatusChipProperties): React.JSX.Element {
    return React.createElement(
        Chip,
        {
            ...(href !== undefined && { href }),
            label: title ?? label,
            className: className ?? "font-mono"
        },
        React.createElement(StatusDot, { status, label: stateLabel }),
        // The chip wraps as text, so the space after the mark belongs to the name.
        React.createElement("span", { className: "ml-1.5" }, label)
    );
}

export interface ChipListProperties<TItem = string> {
    readonly items: readonly TItem[];
    /**
  How each item is rendered; defaults to a plain label chip. Use this when an
  item needs to be something other than a chip (a link, or a chip carrying two
  facts). To restyle every chip, use `className` instead so the shared chip
  presentation is preserved.
  */
    readonly renderItem?: ((item: TItem) => React.ReactNode) | undefined;
    /**
  React key for each item. Defaults to the item itself, which is only correct
  when the items are already unique strings; pass this for any other shape.
  */
    readonly renderKey?: ((item: TItem) => React.Key) | undefined;
    /**
  Extra classes applied to every chip in the list.
  */
    readonly className?: string | undefined;
    /**
  Copy for the empty case, so absence never reads as a blank cell.
  */
    readonly emptyLabel: string;
    /**
  Marks the list for tests and for stable browser assertions.
  */
    readonly testId?: string | undefined;
}

/**
Render a wrapping list of chips.

This is a function rather than a component on purpose. Every Console view
builds elements with `React.createElement`, and TypeScript resolves a generic
component's type parameter to its constraint there — every `renderItem`
parameter arrived as `unknown`, so passing a list of anything but plain
strings could not type-check. Calling a generic function directly keeps the
item type inferred from `items`.
*/
export function chipList<TItem = string>({
    items,
    renderItem,
    renderKey,
    className,
    emptyLabel,
    testId
}: ChipListProperties<TItem>): React.ReactElement {
    if (items.length === 0) {
        return React.createElement("span", { className: MUTED_META_CLASS }, emptyLabel);
    }
    return React.createElement(
        "ul",
        {
            className: "m-0 flex list-none flex-wrap items-center gap-1 p-0",
            ...(testId !== undefined && { "data-chips": testId })
        },
        ...items.map((item, index) =>
            React.createElement(
                "li",
                {
                    // The default key is the item itself, which only works for string
                    // items; any other shape supplies `renderKey`, and the fallback keeps
                    // React from warning if it does not.
                    key: renderKey === undefined ? ((item as React.Key) ?? `chip-${index}`) : renderKey(item),
                    // `max-w-full` as well as `min-w-0`: the chip's own `max-w-full`
                    // resolves against this element, so without a cap here the li sizes
                    // to its content and the chip's limit is measured against a
                    // container that was never smaller. A single long identifier then
                    // runs out of the panel and the region has to be scrolled sideways
                    // to read. The cap lets the chip wrap within the available width.
                    className: "flex min-w-0 max-w-full items-center"
                },
                renderItem === undefined
                    ? React.createElement(
                          Chip,
                          className === undefined ? null : { className },
                          // The default chip renders the item as its own label.
                          item as string
                      )
                    : renderItem(item)
            )
        )
    );
}
