import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { FacetLinks } from "../src/components/filters/FacetLinks.ts";

function renderFacet(selected: string): string {
    return renderToStaticMarkup(
        React.createElement(FacetLinks, {
            label: "Outcome",
            options: [
                { value: "all", label: "All", count: 0 },
                { value: "failed", label: "Failed" }
            ],
            selected,
            href: (value) => `/github?outcome=${value}`,
            dataAttribute: "data-run-outcome"
        })
    );
}

test("a facet is a group named by its visible label", () => {
    const markup = renderFacet("all");
    const labelId = /role="group" aria-labelledby="([^"]+)"/u.exec(markup)?.[1];
    assert.ok(labelId, markup);
    assert.ok(markup.includes(`<span id="${labelId}"`));
    assert.match(markup, />Outcome<\/span>/u);
    // Links that narrow a view are not tabs.
    assert.doesNotMatch(markup, /role="tab/u);
});

test("exactly the selected choice is marked current, and a zero count is shown", () => {
    const markup = renderFacet("failed");
    assert.equal(markup.match(/aria-current="true"/gu)?.length, 1);
    assert.match(markup, /<a\b(?=[^>]*aria-current="true")(?=[^>]*data-run-outcome="failed")[^>]*>Failed<\/a>/u);
    assert.match(markup, />All 0<\/a>/u);
});
