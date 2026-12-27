import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { type ColumnDef } from "@tanstack/react-table";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { DataTable, type DataTableFeatures } from "../src/components/tables/DataTable.ts";
import { modelAvailabilityColumn } from "../src/features/providers/ProviderTableColumns.ts";

/**
A table header is a label, and a label has to fit its column.

The Console's own contract says it twice: "A column's weight must be large
enough for its own header", and a header wraps rather than truncating. The
browser acceptance measures the consequence: at 390px a header that does not
fit its column is clipped content, and a clipped header is a failure.

The two rules are the same rule seen from two sides. The weight is the fix;
the wrap is the floor under it. Both are needed, because the floor is what
keeps an unmeasured table from clipping, and the weight is what keeps the
header on one line.
*/

interface Row {
    readonly id: string;
}

const COLUMNS: readonly ColumnDef<DataTableFeatures, Row>[] = [
    {
        id: "availability",
        header: "Availability",
        cell: ({ row: { original: row } }) => row.id
    }
];

test("a header label can shrink, so a narrow column wraps it rather than clipping it", () => {
    const markup = renderToStaticMarkup(
        React.createElement(DataTable<Row>, {
            data: [{ id: "sonnet" }],
            columns: COLUMNS,
            keyExtractor: (row) => row.id,
            emptyMessage: "No models."
        })
    );
    // A flex item's automatic minimum size is its min-content size, and
    // `overflow-wrap: break-word` does not reduce that size -- only
    // `overflow-wrap: anywhere` does. So a label that cannot shrink cannot
    // break either, and a column too narrow for one long word clips it.
    const label = markup.match(/<span[^>]*data-column-label="availability"[^>]*>/u)?.[0];
    assert.notEqual(label, undefined, "the header renders a label element");
    assert.match(label!, /class="[^"]*min-w-0[^"]*"/u, "the header's label has to be allowed to shrink below its min-content width");
});

function sourceOf(relativePath: string): string {
    return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

test("a one-word header declares the weight its own header needs", () => {
    // "Availability" is one long word: it cannot wrap at a word boundary, so
    // its column has to be wide enough to hold it. Both model tables share
    // `modelAvailabilityColumn()`, which declares the same weight as Workspaces.
    const availabilityColumn = modelAvailabilityColumn();
    assert.equal(availabilityColumn.header, "Availability");
    assert.ok(
        typeof availabilityColumn.meta?.weight === "number" && availabilityColumn.meta.weight >= 160,
        "modelAvailabilityColumn declares at least 160px weight for its header"
    );
    for (const [name, path] of [
        ["the provider detail's model table", "../src/features/providers/ProviderDetailView.ts"],
        ["the providers list's model table", "../src/features/providers/ProviderTableColumns.ts"]
    ] as const) {
        assert.match(sourceOf(path), /modelAvailabilityColumn\(/u, `${name} uses shared modelAvailabilityColumn()`);
    }
});

test("column help keeps the header name clear and gives keyboard users a real control", () => {
    const helpText = "Explains this column.";
    const markup = renderToStaticMarkup(
        React.createElement(DataTable<Row>, {
            data: [{ id: "item" }],
            columns: [
                {
                    id: "meaning",
                    header: "Meaning",
                    cell: ({ row: { original: row } }) => row.id,
                    meta: { headerHelp: helpText }
                }
            ],
            keyExtractor: (row) => row.id,
            emptyMessage: "No items."
        })
    );

    assert.match(markup, /<th[^>]*aria-label="Meaning"[^>]*>/u, "help does not become part of the column header's accessible name");
    const trigger = markup.match(/<button[^>]*data-column-help="meaning"[^>]*>\?<\/button>/u)?.[0];
    assert.notEqual(trigger, undefined, "the help marker is a button in the server-rendered header");
    assert.match(trigger!, /aria-label="Help for Meaning"/u);
    assert.match(trigger!, /aria-expanded="false"/u);
    const descriptionId = trigger!.match(/aria-describedby="([^"]+)"/u)?.[1];
    assert.notEqual(descriptionId, undefined, "the help control always points to its explanation");
    assert.match(markup, new RegExp(`id="${descriptionId}" class="sr-only">${helpText}</span>`, "u"));
    assert.doesNotMatch(trigger!, /title=/u, "the same explanation is not exposed through a duplicate native title");
    assert.equal(markup.split(helpText).length - 1, 1, "the explanation has one screen-reader source before activation");
});
