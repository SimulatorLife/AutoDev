import assert from "node:assert/strict";
import test from "node:test";

import { hasControlCharacters, isBoundedText } from "../src/shared/text-guards.ts";

/**
Single-line string validation: C0/DEL control-character rejection and
inclusive UTF-16 length-bounded non-empty text checks.
*/
const DEL_CHAR = "\u{7F}";
const LATIN_E_ACUTE = "\u{E9}";
const C1_PAD_CHAR = "\u{80}";
const GAMEPAD_EMOJI = "\u{1F3AE}";

test("every C0 control character and DEL is refused", () => {
    for (let code = 0; code <= 0x1f; code += 1) {
        assert.equal(hasControlCharacters(`a${String.fromCharCode(code)}b`), true, `U+${code.toString(16)}`);
    }
    assert.equal(hasControlCharacters(`a${DEL_CHAR}b`), true);
});

test("printable text, including non-ASCII and astral characters, is accepted", () => {
    assert.equal(hasControlCharacters(""), false);
    assert.equal(hasControlCharacters("workspace-1 ~/game/build"), false);
    assert.equal(hasControlCharacters(`caf${LATIN_E_ACUTE} ${C1_PAD_CHAR} ${GAMEPAD_EMOJI}`), false);
});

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
    assert.equal(isBoundedText("nul\0character"), false);
    assert.equal(isBoundedText(`delete${DEL_CHAR}`), false);
    assert.equal(isBoundedText(null), false);
    assert.equal(isBoundedText(12), false);
});
