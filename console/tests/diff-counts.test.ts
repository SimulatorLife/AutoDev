import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { DiffCounts } from "../src/components/ui/DiffCounts.ts";

test("a diff count wears the colour of its meaning and is written with that meaning's sign", () => {
    const markup = renderToStaticMarkup(
        React.createElement(DiffCounts, {
            parts: [
                { value: 12, tone: "added", label: "Added files" },
                { value: 3, tone: "modified", label: "Modified files" },
                { value: 4, tone: "removed", label: "Deleted files" },
                { value: 1, tone: "renamed", label: "Renamed files" }
            ]
        })
    );

    assert.match(markup, /<span class="text-diff-added" title="Added files">\+12<\/span>/u);
    assert.match(markup, /<span class="text-diff-modified" title="Modified files">~3<\/span>/u);
    assert.match(markup, /<span class="text-diff-removed" title="Deleted files">-4<\/span>/u);
    assert.match(markup, /<span class="text-diff-renamed" title="Renamed files">R1<\/span>/u);
});

test("a run of diff counts separates its parts with the separator it was given", () => {
    const markup = renderToStaticMarkup(
        React.createElement(DiffCounts, {
            parts: [
                { value: 1200, tone: "added" },
                { value: 45, tone: "removed" }
            ],
            separator: " / "
        })
    );

    assert.match(markup, />\+1,200<\/span> \/ <span class="text-diff-removed">-45</u);
    assert.doesNotMatch(markup, /title=/u);
});

test("a diff count without a label carries no title", () => {
    const markup = renderToStaticMarkup(React.createElement(DiffCounts, { parts: [{ value: 0, tone: "removed" }] }));

    assert.match(markup, /<span class="text-diff-removed">-0<\/span>/u);
});
