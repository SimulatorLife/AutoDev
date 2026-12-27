import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { FilterBar, FilterSearchField } from "../src/components/filters/FilterBar.ts";

test("FilterBar renders the feature-owned reset URL with preserved scope", () => {
    const markup = renderToStaticMarkup(
        React.createElement(
            FilterBar,
            {
                label: "Record filters",
                action: "/memory",
                preserved: [
                    { name: "tab", value: "records" },
                    { name: "workspaceId", value: "SimulatorLife/AutoDev" }
                ],
                resetHref: "/memory?tab=records&workspaceId=SimulatorLife%2FAutoDev"
            },
            React.createElement(FilterSearchField, {
                name: "query",
                defaultValue: "deployment",
                label: "Search memory claims",
                placeholder: "Search memory claims..."
            })
        )
    );

    const resetAttribute = markup.indexOf('data-filter-reset="true"');
    assert.notEqual(resetAttribute, -1, "FilterBar must render the explicit reset destination");
    const resetLink = markup.slice(markup.lastIndexOf("<a", resetAttribute), markup.indexOf(">", resetAttribute) + 1);
    assert.ok(resetLink.includes('href="/memory?tab=records&amp;workspaceId=SimulatorLife%2FAutoDev"'));
    assert.ok(markup.includes(">Clear filters</a>"));
});

test("FilterBar omits the reset action without a feature-owned destination", () => {
    const markup = renderToStaticMarkup(React.createElement(FilterBar, { label: "Tool filters", action: "/tools" }));

    assert.doesNotMatch(markup, /data-filter-reset/u);
});
