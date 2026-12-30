import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StatusDot } from "../src/components/status/StatusBadge.ts";

function markOf(status: string): { readonly shape: string; readonly geometry: string } {
    const markup = renderToStaticMarkup(React.createElement(StatusDot, { status, label: status }));
    assert.match(markup, new RegExp(`role="img" aria-label="${status}"`, "u"));
    const classes = markup.match(/class="([^"]*)"/u)?.[1]?.split(" ") ?? [];
    return {
        shape: markup.match(/data-status-cue="([^"]*)"/u)?.[1] ?? "",
        geometry: classes.filter((name) => !/-(?:success|warning|error|accent|neutral)$/u.test(name)).join(" ")
    };
}

test("states with different meanings keep different marks with the colour removed", () => {
    const marks = ["enabled", "disabled", "unavailable", "error", "pending", "not-observed"].map(markOf);
    assert.equal(new Set(marks.map((mark) => mark.shape)).size, marks.length);
    assert.equal(new Set(marks.map((mark) => mark.geometry)).size, marks.length);
});

test("a state the Console has no mark for is drawn as missing evidence", () => {
    assert.deepEqual(markOf("something-new"), markOf("not-observed"));
});
