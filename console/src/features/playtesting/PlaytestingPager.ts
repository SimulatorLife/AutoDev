import React from "react";

import { Pager } from "../../components/navigation/Pagination.ts";
import { playtestingPageHref, type PlaytestingScope } from "./playtesting-url.ts";

export interface PlaytestingPagerProperties {
    readonly scope: PlaytestingScope;
    /**
    What the list holds, such as "sessions" or "findings".
    */
    readonly noun: string;
    readonly visible: number;
    readonly total: number;
    readonly nextCursor: string | null;
    /**
    The list's own heading, where a page move lands.
    */
    readonly headingId: string;
}

/**
Moves through a Playtesting list, which the Runtime pages by cursor.

A cursor names only the page after it, so the list offers that page and its own
beginning. It has no page numbers and no page before this one to offer; the
browser's Back returns to that.
*/
export function PlaytestingPager({ scope, noun, visible, total, nextCursor, headingId }: PlaytestingPagerProperties): React.JSX.Element {
    const hrefForCursor = (cursor: string): string => `${playtestingPageHref(scope, cursor)}#${headingId}`;
    return React.createElement(Pager, {
        label: `Playtesting ${noun}`,
        summary: `${visible} shown · ${total} matching ${noun}`,
        previous: { label: "First page", href: scope.cursor === null ? null : hrefForCursor("") },
        next: { label: "Next", href: nextCursor === null ? null : hrefForCursor(nextCursor) },
        testId: "playtesting"
    });
}
