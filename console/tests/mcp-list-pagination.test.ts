import assert from "node:assert/strict";
import test from "node:test";

import { pageRows } from "../src/components/navigation/Pagination.ts";
import { mcpsListHref, resolveMcpsListOffset } from "../src/lib/routes.ts";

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

test("MCP pagination links preserve the other collection positions", () => {
    const offsets = { goalOffset: 0, bindingOffset: 20, pendingOffset: 10 } as const;
    assert.equal(mcpsListHref(offsets, "goalOffset", 10), "/mcps?goalOffset=10&bindingOffset=20&pendingOffset=10");
    assert.equal(mcpsListHref(offsets, "bindingOffset", 0), "/mcps?pendingOffset=10");
});
