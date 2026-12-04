import assert from "node:assert/strict";
import { test } from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { LoadingSpinner } from "../src/components/status/LoadingSpinner.ts";
import { workspaceRequestValue } from "../src/features/workspaces/workspace-usage.ts";

test("the spinner is a visual glyph with an announced name and no visible prose", () => {
    const markup = renderToStaticMarkup(React.createElement(LoadingSpinner, { label: "Loading things" }));

    assert.match(markup, /role="status"/u);
    assert.match(markup, /aria-live="polite"/u);
    // A `status` region takes no name from its content, so the label is the
    // element's own name: a reader who finds the pending state by name hears
    // the same words the live region announces.
    assert.match(markup, /aria-label="Loading things"/u);
    assert.match(markup, /<svg\b(?=[^>]*class="[^"]*animate-spin motion-reduce:animate-none)(?=[^>]*aria-hidden="true")/u);
    assert.match(markup, /<span class="sr-only">Loading things<\/span>/u);
});

test("a caller's marker rides on the status element", () => {
    const markup = renderToStaticMarkup(React.createElement(LoadingSpinner, { label: "x", dataAttributes: { "data-probe": "1" } }));
    assert.match(markup, /<span\b(?=[^>]*role="status")(?=[^>]*data-probe="1")/u);
});

test("a pending reading renders the spinner, not the word Pending or a zero", () => {
    const markup = renderToStaticMarkup(workspaceRequestValue({ kind: "pending" }));
    assert.match(markup, /data-workspace-requests="pending"/u);
    assert.match(markup, /data-loading-spinner/u);
    assert.doesNotMatch(markup, />Pending</u);
    assert.doesNotMatch(markup, />0</u);
});

test("unavailable and not-observed readings stay textual, with no spinner", () => {
    for (const kind of ["unavailable", "not-observed"] as const) {
        assert.doesNotMatch(renderToStaticMarkup(workspaceRequestValue({ kind })), /data-loading-spinner/u);
    }
});
