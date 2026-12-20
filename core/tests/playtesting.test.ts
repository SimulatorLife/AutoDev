import assert from "node:assert/strict";
import test from "node:test";

import { assertPlaytestEvidenceLocator, categorizeMiniPxiEnjValue } from "../src/playtesting/index.ts";

test("categorizeMiniPxiEnjValue preserves each official native Likert value", () => {
    assert.deepEqual([-3, -2, -1, 0, 1, 2, 3].map(categorizeMiniPxiEnjValue), [-3, -2, -1, 0, 1, 2, 3]);
    assert.throws(() => categorizeMiniPxiEnjValue(4), /integer in \[-3,3\]/u);
});

test("assertPlaytestEvidenceLocator rejects an unknown kind and a negative step", () => {
    assert.doesNotThrow(() => assertPlaytestEvidenceLocator({ kind: "event", id: "evt-1", step: 3 }));
    assert.throws(() => assertPlaytestEvidenceLocator({ kind: "not-a-kind", id: "x" }), /locator kind must be one of/u);
    assert.throws(() => assertPlaytestEvidenceLocator({ kind: "event", id: "evt-1", step: -1 }), /step must be a non-negative integer/u);
});
