import assert from "node:assert/strict";
import test from "node:test";

import { parseIntegerPrefix, parseNonNegativeInteger } from "@simulatorlife/autodev-runtime/shared/environment";

test("parseNonNegativeInteger falls back when the value is undefined", () => {
    assert.equal(parseNonNegativeInteger(undefined, 42), 42);
});

test("parseNonNegativeInteger falls back when the value is empty", () => {
    assert.equal(parseNonNegativeInteger("", 42), 42);
});

test("parseNonNegativeInteger falls back when the value is not a number", () => {
    assert.equal(parseNonNegativeInteger("not-a-number", 42), 42);
});

test("parseNonNegativeInteger falls back when the value is negative", () => {
    assert.equal(parseNonNegativeInteger("-5", 42), 42);
});

test("parseNonNegativeInteger accepts zero", () => {
    assert.equal(parseNonNegativeInteger("0", 42), 0);
});

test("parseNonNegativeInteger accepts an ordinary positive value", () => {
    assert.equal(parseNonNegativeInteger("4100", 42), 4100);
});

test("parseNonNegativeInteger accepts a parseInt-style numeric prefix", () => {
    assert.equal(parseNonNegativeInteger("4000abc", 42), 4000);
});

test("parseNonNegativeInteger truncates a fractional value", () => {
    assert.equal(parseNonNegativeInteger("10.9", 42), 10);
});

test("parseIntegerPrefix handles signed decimal and hexadecimal prefixes", () => {
    assert.equal(parseIntegerPrefix("  +4000abc"), 4000);
    assert.equal(parseIntegerPrefix("10.9"), 10);
    assert.equal(parseIntegerPrefix("0x10ms"), 16);
    assert.equal(parseIntegerPrefix("-0X10ms"), -16);
    assert.equal(parseIntegerPrefix("0xabCtail"), 171);
    assert.equal(parseIntegerPrefix("0xABtail"), 0);
    assert.equal(parseIntegerPrefix("0x"), 0);
    assert.equal(parseIntegerPrefix("0xg"), 0);
    assert.equal(parseIntegerPrefix("0b11"), 0);
    assert.ok(Number.isNaN(parseIntegerPrefix("not-a-number")));
});
