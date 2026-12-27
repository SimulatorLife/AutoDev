import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { type PagePosition, Pagination } from "../src/components/navigation/Pagination.ts";

const filteredHref = (offset: number): string => "/memory?tab=records&workspaceId=fixture%2Fgame&query=deploy&offset=" + offset;

function renderPagination(page: PagePosition): string {
    return (
        renderToStaticMarkup(
            React.createElement(Pagination, {
                ...page,
                label: "Memory records",
                hrefForOffset: filteredHref
            })
        ) ?? ""
    );
}

function previousLink(markup: string): string | undefined {
    return /<a\b(?=[^>]*rel="prev")[^>]*>[^<]*<\/a>/u.exec(markup)?.[0];
}

test("an obsolete bookmark recovers directly to the valid last page with filters intact", () => {
    const markup = renderPagination({ offset: 500, limit: 50, total: 120 });
    const recoveryLink = previousLink(markup);

    assert.ok(recoveryLink);
    assert.match(recoveryLink, /href="\/memory\?tab=records&amp;workspaceId=fixture%2Fgame&amp;query=deploy&amp;offset=100"/u);
    assert.match(recoveryLink, />Last page<\/a>/u);
    assert.match(markup, /No rows on this page/u);
    assert.doesNotMatch(markup, /offset=450/u);
    // The stale offset stays unselected; the page strip does not claim the last
    // page is the one that was rendered.
    assert.doesNotMatch(markup, /aria-current="page"/u);
});

test("a stale one-page bookmark returns to its only page", () => {
    const markup = renderPagination({ offset: 500, limit: 50, total: 12 });
    const recoveryLink = previousLink(markup);

    assert.ok(recoveryLink);
    assert.match(recoveryLink, /href="\/memory\?tab=records&amp;workspaceId=fixture%2Fgame&amp;query=deploy&amp;offset=0"/u);
    assert.match(recoveryLink, />Last page<\/a>/u);
    assert.doesNotMatch(markup, /offset=450/u);
});

test("an empty collection resets a stale offset to its first page", () => {
    const markup = renderPagination({ offset: 500, limit: 50, total: 0 });
    const recoveryLink = previousLink(markup);

    assert.ok(recoveryLink);
    assert.match(recoveryLink, /href="\/memory\?tab=records&amp;workspaceId=fixture%2Fgame&amp;query=deploy&amp;offset=0"/u);
    assert.match(recoveryLink, />First page<\/a>/u);
    assert.match(markup, /No rows</u);
    assert.doesNotMatch(markup, /offset=450/u);
});

test("an in-range page keeps ordinary Previous and Next navigation", () => {
    const markup = renderPagination({ offset: 50, limit: 50, total: 120 });
    const previous = previousLink(markup);
    const next = /<a\b(?=[^>]*rel="next")[^>]*>[^<]*<\/a>/u.exec(markup)?.[0];

    assert.ok(previous);
    assert.ok(next);
    assert.match(previous, /offset=0/u);
    assert.match(previous, />Previous<\/a>/u);
    assert.match(next, /offset=100/u);
    assert.match(next, />Next<\/a>/u);
});
