import assert from "node:assert/strict";
import test from "node:test";

import { pageRows } from "../src/components/navigation/Pagination.ts";
import { mcpsGoalsHref, resolveMcpsListOffset } from "../src/lib/routes.ts";

test("pageRows returns only the requested range without changing the collection", () => {
    const rows = Array.from({ length: 25 }, (_unused, index) => index);
    assert.deepEqual(pageRows(rows, { offset: 10, limit: 10, total: rows.length }), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    assert.equal(rows.length, 25);
});

test("MCP list offsets snap to page boundaries and clamp to the current collection", () => {
    assert.equal(resolveMcpsListOffset("17", 33), 10);
    assert.equal(resolveMcpsListOffset("99", 33), 30);
    assert.equal(resolveMcpsListOffset("10", 0), 0);
    assert.equal(resolveMcpsListOffset("not-a-number", 33), 0);
    assert.equal(resolveMcpsListOffset(["10", "20"], 33), 0);
});

test("goal page links open at a page boundary and the first page needs no query", () => {
    assert.equal(mcpsGoalsHref(17), "/mcps?goalOffset=10");
    assert.equal(mcpsGoalsHref(0), "/mcps");
});
