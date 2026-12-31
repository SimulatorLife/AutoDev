import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { parsePlaytestingScope } from "../src/features/playtesting/playtesting-url.ts";
import { PlaytestingPager } from "../src/features/playtesting/PlaytestingPager.ts";

function renderPager(cursor: string | undefined, nextCursor: string | null): string {
    return renderToStaticMarkup(
        React.createElement(PlaytestingPager, {
            scope: parsePlaytestingScope({ workspaceId: "fixture/game", view: "sessions", cursor }),
            noun: "sessions",
            visible: 15,
            total: 40,
            nextCursor,
            headingId: "playtesting-episodes-heading"
        })
    );
}

test("a cursor list offers its next page and its beginning, and never a page number", () => {
    const first = renderPager(undefined, "c2");
    assert.match(first, />15 shown · 40 matching sessions</u);
    assert.match(first, /<span aria-disabled="true"[^>]*>First page<\/span>/u);
    assert.match(first, /<a\b(?=[^>]*cursor=c2#playtesting-episodes-heading")(?=[^>]*workspaceId=fixture)[^>]*>Next<\/a>/u);
    assert.doesNotMatch(first, /aria-current="page"|aria-label="Page /u);

    const last = renderPager("c2", null);
    assert.match(last, /<a\b(?=[^>]*rel="prev")(?![^>]*cursor=)[^>]*>First page<\/a>/u);
    assert.match(last, /<span aria-disabled="true"[^>]*>Next<\/span>/u);
});

test("a list that fits one page states what it holds and offers no navigation", () => {
    const only = renderPager(undefined, null);
    assert.match(only, /15 shown/u);
    assert.doesNotMatch(only, /<nav|<a\b|aria-disabled/u);
});
