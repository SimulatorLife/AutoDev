import assert from "node:assert/strict";
import test from "node:test";

import { type ColumnDef } from "@tanstack/react-table";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StatCard } from "../src/components/cards/StatCard.ts";
import { DetailValue, FieldBox } from "../src/components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, NOT_OBSERVED_VALUE, presentValue, StatusBadge } from "../src/components/status/StatusBadge.ts";
import { DataTable, type DataTableFeatures } from "../src/components/tables/DataTable.ts";

/**
An absent value is a placeholder, not a phrase.

The Console used to print "Not observed" in every value slot -- a grid fact, a
table cell, a stat -- so the same two words ran down every column of every
table, competing with the numbers beside them. A value slot with no value now
renders a muted en dash, and the word survives where it earns its place: the
hover title, the screen-reader text, and every place where the *state* is the
answer rather than a measurement (a badge, a panel verdict, a notice).

These tests pin the shape of that contract, so a later change cannot quietly
put the phrase back into a value slot or turn the dash into a bare shape with
nothing behind it.
*/

interface Row {
    readonly id: string;
}

const ROWS: readonly Row[] = [{ id: "a" }];

function render(node: React.ReactElement): string {
    return renderToStaticMarkup(node);
}

/**
The markup with everything that is not visible on screen removed: the
screen-reader text and the hover titles.

The placeholder carries the word in both of those, so the visible part of a
value slot is the dash alone -- and that is what these tests assert about.
*/
function visibleMarkup(markup: string): string {
    return markup.replaceAll(/<span class="sr-only">[^<]*<\/span>/gu, "").replaceAll(/title="[^"]*"/gu, "");
}

test("an absent value renders a muted en dash that still says what it stands for", () => {
    const markup = render(NOT_OBSERVED_VALUE);

    // The dash is the visible glyph, and it is hidden from assistive
    // technology so it is not read as a stray character.
    assert.match(markup, /<span aria-hidden="true">–<\/span>/u);
    // The muted treatment is the point: an empty cell must not shout.
    assert.match(markup, /class="text-fg-muted"/u);
    // The word is the hover title and the screen-reader text, so the dash is
    // never a bare shape and never a silent zero.
    assert.match(markup, new RegExp(`title="${NOT_OBSERVED_LABEL}"`, "u"));
    assert.match(markup, new RegExp(`class="sr-only">${NOT_OBSERVED_LABEL}<`, "u"));
    assert.match(markup, /data-not-observed="true"/u);
});

test("presentValue turns the phrase into the placeholder and leaves every other value alone", () => {
    // The phrase, wherever a formatter produced it, becomes the placeholder.
    assert.equal(presentValue(NOT_OBSERVED_LABEL), NOT_OBSERVED_VALUE);

    // A measured zero is a measurement and stays a zero -- never a dash.
    assert.equal(presentValue("0"), "0");
    assert.equal(presentValue(0), 0);
    // A real value, and a composed one, are untouched.
    assert.equal(presentValue("12 requests"), "12 requests");
    const composed = React.createElement("span", null, "1 / 2");
    assert.equal(presentValue(composed), composed);
});

test("the shared value slots render the placeholder for an absent value", () => {
    // A stat.
    const card = render(React.createElement(StatCard, { title: "Ready", value: NOT_OBSERVED_LABEL }));
    assert.match(card, /data-not-observed="true"/u);
    assert.doesNotMatch(visibleMarkup(card), new RegExp(NOT_OBSERVED_LABEL, "u"));

    // A grid fact.
    const detail = render(React.createElement(DetailValue, { label: "Workspace" }, NOT_OBSERVED_LABEL));
    assert.match(detail, /data-not-observed="true"/u);
    assert.doesNotMatch(visibleMarkup(detail), new RegExp(NOT_OBSERVED_LABEL, "u"));

    // A boxed field.
    const field = render(React.createElement(FieldBox, { label: "Last seen" }, NOT_OBSERVED_LABEL));
    assert.match(field, /data-not-observed="true"/u);
    assert.doesNotMatch(visibleMarkup(field), new RegExp(NOT_OBSERVED_LABEL, "u"));

    // A table cell.
    const columns: readonly ColumnDef<DataTableFeatures, Row>[] = [
        {
            id: "value",
            header: "Value",
            cell: () => NOT_OBSERVED_LABEL
        }
    ];
    const table = render(
        React.createElement(DataTable<Row>, {
            data: ROWS,
            columns,
            keyExtractor: (row) => row.id,
            emptyMessage: "No rows."
        })
    );
    assert.match(table, /data-not-observed="true"/u);
    assert.doesNotMatch(visibleMarkup(table), new RegExp(NOT_OBSERVED_LABEL, "u"));
});

test("the word stays where the state is the answer", () => {
    // A badge is a verdict, not a measurement, so it keeps the word -- visibly,
    // not only to a screen reader.
    const badge = render(React.createElement(StatusBadge, { status: NOT_OBSERVED_STATUS }));
    assert.match(badge, new RegExp(`>${NOT_OBSERVED_LABEL}<`, "u"));
    assert.doesNotMatch(badge, /data-not-observed="true"/u);
});
