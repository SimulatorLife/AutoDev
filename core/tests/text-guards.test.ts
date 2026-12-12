import assert from "node:assert/strict";
import test from "node:test";

import { isBoundedText } from "../src/shared/text-guards.ts";

test("isBoundedText accepts non-empty text within the inclusive UTF-16 length bound", () => {
    assert.equal(isBoundedText("visible text", 12), true);
    assert.equal(isBoundedText("x".repeat(256)), true);
    assert.equal(isBoundedText("x".repeat(257)), false);
    assert.equal(isBoundedText("😀", 2), true);
    assert.equal(isBoundedText("😀", 1), false);
});

test("isBoundedText rejects blank text, control characters, and non-strings", () => {
    assert.equal(isBoundedText(""), false);
    assert.equal(isBoundedText("  \t  "), false);
    assert.equal(isBoundedText("line\nbreak"), false);
    assert.equal(isBoundedText("nul\u0000character"), false);
    assert.equal(isBoundedText("delete\u007f"), false);
    assert.equal(isBoundedText(null), false);
    assert.equal(isBoundedText(12), false);
});
