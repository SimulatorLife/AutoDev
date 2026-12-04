import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { errorMessage } from "../src/shared/error-message.ts";

const RUNTIME_SOURCE_ROOT = fileURLToPath(new URL("../src", import.meta.url));
const OWNER = path.join(RUNTIME_SOURCE_ROOT, "shared", "error-message.ts");
const INLINE_ERROR_MESSAGE = /(\w+) instanceof Error \? \1\.message : String\(\1\)/;

test("errorMessage reads an Error's message, including subclasses", () => {
    assert.equal(errorMessage(new Error("boom")), "boom");
    assert.equal(errorMessage(new TypeError("bad type")), "bad type");
});

test("errorMessage stringifies thrown non-Error values instead of dropping them", () => {
    assert.equal(errorMessage("plain string"), "plain string");
    assert.equal(errorMessage(42), "42");
    assert.equal(errorMessage(undefined), "undefined");
    assert.equal(errorMessage({ toString: () => "custom" }), "custom");
});

test("Runtime sources read caught values through errorMessage rather than an inline copy", () => {
    const offenders = readdirSync(RUNTIME_SOURCE_ROOT, { recursive: true, encoding: "utf8" })
        .filter((relative) => relative.endsWith(".ts"))
        .map((relative) => path.join(RUNTIME_SOURCE_ROOT, relative))
        .filter((file) => file !== OWNER && INLINE_ERROR_MESSAGE.test(readFileSync(file, "utf8")))
        .map((file) => path.relative(RUNTIME_SOURCE_ROOT, file));
    assert.deepEqual(offenders, []);
});
