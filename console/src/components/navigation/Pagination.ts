import React from "react";

import { NavigationLink } from "./NavigationLink.ts";

/**
Page navigation for a bounded Console collection.

The target state requires the Console to "reuse generic browsing primitives"
over the records a control API pages, and the Memory target names
browse/search/pagination as part of the feature. Memory was reading two
paged collections through that contract and rendering neither one's second
page: `/control/memory/records` and `/control/memory/experiences` both take a
bounded `limit`/`offset` and return a `total` beside the page, the Runtime
defaults to 50 rows, and the Console sent no page parameters at all. So the
views correctly said "50 of 1,204 records" and then gave the operator no way
to reach the other 1,154. A count that reports more than the page holds is
only useful if something can act on it.

Navigation is a pair of server-addressable Next.js links: the page position
remains real query state, bookmarkable, shareable, reachable by the back
button, and still works without JavaScript. With the client active, Next.js
performs an in-place route transition rather than reloading the document.

There is a page-number strip as well, because a count that reports more
than the page holds is only useful if something can act on it: the Memory
records page holds 50 of 1,204 rows, and Previous and Next alone are
twenty-three clicks to the last page. The strip's links are safe to build
from the total and the page size -- every one of them is an exact multiple
of the page size, which is the grid the URL resolver snaps an offset to --
and the strip shows a window around the current page rather than every
page, so a collection of a hundred pages does not become a row of a hundred
links.

A stale offset keeps a recovery link to the last valid page. An empty
collection offers a link to its first page.

The unavailable direction renders as inert text rather than a dead `<a>`: an
anchor with no `href` is not focusable, so a keyboard operator would have no
way to discover that the control exists at all.
*/

/**
One page's position in a bounded collection.
*/
export interface PagePosition {
    /**
  Rows skipped before this page. Always a multiple of `limit`.
  */
    readonly offset: number;
    /**
  Rows the collection asked for. Always one of the accepted page sizes.
  */
    readonly limit: number;
    /**
  Rows the collection reports in total, across every page.
  */
    readonly total: number;
}

export interface PaginationProperties extends PagePosition {
    /**
  What is being paged: "Records", "Experiences". Names the navigation.
  */
    readonly label: string;
    /**
  Href for a target offset. The caller owns the surrounding filters.
  */
    readonly hrefForOffset: (offset: number) => string;
    /**
  Marks the navigation for tests and stable browser assertions.
  */
    readonly testId?: string | undefined;
    /**
    Names the set the total counts when it is narrower than the collection, such
    as "in this view". A named set states its range even when it fits one page.
    */
    readonly scopeNote?: string | undefined;
}

/**
One direction of a pager. A null `href` means there is nothing that way.
*/
export interface PagerStep {
    readonly label: string;
    readonly href: string | null;
}

export interface PagerProperties {
    /**
    What is being paged: "Records", "Sessions". Names the navigation.
    */
    readonly label: string;
    /**
    What this page holds, in the terms its source can vouch for.
    */
    readonly summary: string;
    readonly previous: PagerStep;
    readonly next: PagerStep;
    /**
    The page numbers between the two steps, for a collection whose size is known.
    */
    readonly pages?: React.ReactNode;
    readonly testId?: string | undefined;
}

const NAV_CLASS = "flex flex-wrap items-center gap-3 border-t border-border pt-3 text-sm text-fg-muted";

const LINK_CLASS = "rounded border border-border-strong bg-surface-raised px-3 py-1.5 text-sm font-medium text-fg transition-colors hover:bg-hover";

/**
An unavailable direction keeps the row's shape so the control does not shift
as the operator reaches an edge, and says so to assistive technology rather
than pretending to be an action.
*/
const INERT_CLASS = `${LINK_CLASS} cursor-not-allowed opacity-60`;

/**
The first row index past this page.
*/
function endOfPage(page: PagePosition): number {
    return page.offset + page.limit;
}

/**
Rows visible on one page of a collection.
*/
export function pageRows<T>(rows: readonly T[], page: PagePosition): readonly T[] {
    return rows.slice(page.offset, endOfPage(page));
}

/**
The inclusive row range this page shows.

Two states have no range to report. An empty collection would render the
impossible `1–0`. An offset past the end -- which a hand-edited or stale
bookmark reaches, and which the Runtime answers with an empty page rather
than an error -- would render a range starting beyond the total, so it says
what is actually true: the collection has rows, this page does not.
*/
const EN_DASH = "\u{2013}";

function pageRangeLabel(page: PagePosition): string {
    if (page.total === 0) return "No rows";
    if (page.offset >= page.total) return "No rows on this page";
    const first = page.offset + 1;
    const last = Math.min(endOfPage(page), page.total);
    return `${first}${EN_DASH}${last} of ${page.total}`;
}

/**
How many pages the collection holds.
*/
function pageCount(page: PagePosition): number {
    if (page.limit <= 0) return 0;
    return Math.ceil(page.total / page.limit);
}

/**
The offset of the collection's last real page.
*/
function lastPageOffset(page: PagePosition): number {
    if (page.limit <= 0 || page.total <= 0) return 0;
    return Math.floor((page.total - 1) / page.limit) * page.limit;
}

/**
Whether each direction has somewhere to go and where a stale page recovers.
*/
function pageDirections(page: PagePosition): {
    readonly hasPrevious: boolean;
    readonly previousLabel: "Previous" | "Last page" | "First page";
    readonly previousTarget: number;
    readonly hasNext: boolean;
} {
    const isEmpty = page.total === 0;
    const isPastEnd = page.offset >= page.total;
    return {
        hasPrevious: page.offset > 0,
        previousLabel: isEmpty ? "First page" : isPastEnd ? "Last page" : "Previous",
        previousTarget: isEmpty ? 0 : Math.min(Math.max(0, page.offset - page.limit), lastPageOffset(page)),
        hasNext: endOfPage(page) < page.total
    };
}

/**
One entry in the page strip: a page, or a gap where pages are skipped.
*/
type PageStripEntry = { readonly kind: "page"; readonly page: number } | { readonly kind: "gap" };

/**
The pages the strip shows.

A short collection shows every page. A long one shows the first, the last,
and a window around the page the operator is on -- so the strip is a way
into the collection, not the collection itself.
*/
function pageStrip(page: PagePosition): PageStripEntry[] {
    const count = pageCount(page);
    if (count <= 0) return [];
    if (count <= 5) {
        return Array.from({ length: count }, (_unused, index) => ({
            kind: "page" as const,
            page: index + 1
        }));
    }
    const current = currentPageNumber(page);
    const entries: PageStripEntry[] = [{ kind: "page", page: 1 }];
    const start = Math.max(2, current - 1);
    const end = Math.min(count - 1, current + 1);
    if (start > 2) entries.push({ kind: "gap" });
    for (let pageNumber = start; pageNumber <= end; pageNumber += 1) {
        entries.push({ kind: "page", page: pageNumber });
    }
    if (end < count - 1) entries.push({ kind: "gap" });
    entries.push({ kind: "page", page: count });
    return entries;
}

/**
The page the operator is on, counted from one.
*/
function currentPageNumber(page: PagePosition): number {
    if (page.limit <= 0) return 1;
    return Math.floor(page.offset / page.limit) + 1;
}

function pagerStep(step: PagerStep, relationship: "prev" | "next"): React.JSX.Element {
    return step.href === null
        ? React.createElement("span", { "aria-disabled": "true", className: INERT_CLASS }, step.label)
        : React.createElement(NavigationLink, { href: step.href, rel: relationship, className: LINK_CLASS }, step.label);
}

/**
The presentation every paged list shares: what this page holds, and a step each
way.

It makes no claim about the collection's size. `Pagination` adds page numbers
where the total is known; a cursor stream or an open-ended history passes only
the steps it really has. A list with nowhere to go shows its summary alone.
*/
export function Pager({ label, summary, previous, next, pages, testId }: PagerProperties): React.JSX.Element {
    const hasSteps = previous.href !== null || next.href !== null;
    return React.createElement(
        hasSteps ? "nav" : "div",
        {
            ...(hasSteps && { "aria-label": `${label} pagination` }),
            className: NAV_CLASS,
            ...(testId !== undefined && { "data-pagination": testId })
        },
        React.createElement("span", { className: "mr-auto", "data-page-range": "true" }, summary),
        hasSteps ? React.createElement(React.Fragment, null, pagerStep(previous, "prev"), pages, pagerStep(next, "next")) : null
    );
}

export function Pagination({ label, offset, limit, total, hrefForOffset, testId, scopeNote }: PaginationProperties): React.JSX.Element | null {
    // A collection that fits in one page needs no navigation, *unless* the reader
    // is not on the first page of it: a bookmark past the end of a small
    // collection is exactly the state with nothing to act on and something to
    // recover from, so the bar stays to carry a recovery action.
    if (scopeNote === undefined && offset === 0 && total <= limit) return null;
    const page = { offset, limit, total };
    const { hasPrevious, previousLabel, previousTarget, hasNext } = pageDirections(page);

    /**
  The pages themselves.
  
  The current page is text rather than a link: it is where the operator
  already is, and `aria-current` says so to assistive technology.
  */
    const strip = pageStrip(page).map((entry, index) =>
        entry.kind === "gap"
            ? React.createElement(
                  "span",
                  {
                      // The strip can carry two gaps -- one on each side of the window --
                      // so the key carries its place rather than its kind.
                      key: `gap-${index}`,
                      "aria-hidden": "true",
                      className: "px-1 text-fg-muted"
                  },
                  "…"
              )
            : entry.page === currentPageNumber(page)
              ? React.createElement(
                    "span",
                    {
                        key: `page-${entry.page}`,
                        "aria-current": "page",
                        className: "inline-flex min-h-6 items-center px-2 text-sm font-medium text-fg"
                    },
                    String(entry.page)
                )
              : React.createElement(
                    NavigationLink,
                    {
                        key: `page-${entry.page}`,
                        href: hrefForOffset((entry.page - 1) * page.limit),
                        "aria-label": `Page ${entry.page}`,
                        className:
                            "inline-flex min-h-6 items-center rounded px-2 text-sm text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                    },
                    String(entry.page)
                )
    );

    return React.createElement(Pager, {
        label,
        summary: scopeNote === undefined ? pageRangeLabel(page) : `${pageRangeLabel(page)} ${scopeNote}`,
        previous: { label: previousLabel, href: hasPrevious ? hrefForOffset(previousTarget) : null },
        next: { label: "Next", href: hasNext ? hrefForOffset(endOfPage(page)) : null },
        pages: React.createElement("span", { className: "flex flex-wrap items-center gap-0.5" }, ...strip),
        testId
    });
}
