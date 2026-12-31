import assert from "node:assert/strict";
import test from "node:test";

import { tokenize, wrappedCommandIndex } from "../src/shared/shell-tokenize.ts";

test("tokenize splits on whitespace and drops empty runs", () => {
    assert.deepEqual(tokenize("ls -la /tmp"), ["ls", "-la", "/tmp"]);
    assert.deepEqual(tokenize(`${" ".repeat(2)}ls${" ".repeat(3)}-la${" ".repeat(2)}`), ["ls", "-la"]);
    assert.deepEqual(tokenize(""), []);
    assert.deepEqual(tokenize(" ".repeat(3)), []);
});

test("tokenize keeps a double-quoted run as one argument and merges adjacent runs", () => {
    assert.deepEqual(tokenize('echo "a b"'), ["echo", "a b"]);
    assert.deepEqual(tokenize('echo foo"bar baz"qux'), ["echo", "foobar bazqux"]);
    assert.deepEqual(tokenize('echo "unterminated'), ["echo", "unterminated"]);
});

test("tokenize keeps a single-quoted run literal, including backslashes", () => {
    assert.deepEqual(tokenize(String.raw`echo 'a\b'`), ["echo", String.raw`a\b`]);
    assert.deepEqual(tokenize("echo 'a b'"), ["echo", "a b"]);
});

test("tokenize honors double-quote escapes for \", \\, $, and ` only", () => {
    assert.deepEqual(tokenize(String.raw`echo "a\"b"`), ["echo", 'a"b']);
    assert.deepEqual(tokenize(String.raw`echo "a\\b"`), ["echo", String.raw`a\b`]);
    assert.deepEqual(tokenize(String.raw`echo "a\nb"`), ["echo", String.raw`a\nb`]);
});

test("tokenize treats a backslash outside quotes as escaping the next character literally", () => {
    assert.deepEqual(tokenize(String.raw`echo a\ b`), ["echo", "a b"]);
    assert.deepEqual(tokenize(String.raw`echo \"hi`), ["echo", '"hi']);
    assert.deepEqual(tokenize(String.raw`echo a\\b`), ["echo", String.raw`a\b`]);
});

test("tokenize treats a trailing backslash with nothing to escape as a literal character", () => {
    assert.deepEqual(tokenize("echo a\\"), ["echo", "a\\"]);
});

test("wrappedCommandIndex returns 0 when there is no wrapper or environment assignment", () => {
    assert.equal(wrappedCommandIndex(tokenize("ls -la")), 0);
    assert.equal(wrappedCommandIndex([]), 0);
});

test("wrappedCommandIndex skips leading environment assignments", () => {
    assert.equal(wrappedCommandIndex(tokenize("FOO=bar ls")), 1);
    assert.equal(wrappedCommandIndex(tokenize("FOO=bar BAZ=qux ls -la")), 2);
});

test("wrappedCommandIndex skips a bare wrapper command", () => {
    assert.equal(wrappedCommandIndex(tokenize("sudo ls -la")), 1);
    assert.equal(wrappedCommandIndex(tokenize("env ls")), 1);
});

test("wrappedCommandIndex resolves a wrapper invoked by absolute path", () => {
    assert.equal(wrappedCommandIndex(tokenize("/usr/bin/sudo ls")), 1);
});

test("wrappedCommandIndex skips a wrapper's flags, including flags that take a value", () => {
    assert.equal(wrappedCommandIndex(tokenize("sudo -u root ls")), 3);
    assert.equal(wrappedCommandIndex(tokenize("env -u FOO ls")), 3);
});

test("wrappedCommandIndex stops flag scanning at a -- separator", () => {
    assert.equal(wrappedCommandIndex(tokenize("sudo -u root -- ls")), 4);
});

test("wrappedCommandIndex consumes exactly one leading numeric duration for timeout", () => {
    assert.equal(wrappedCommandIndex(tokenize("timeout 10 ls")), 2);
    assert.equal(wrappedCommandIndex(tokenize("timeout -k 5 10 ls")), 4);
});

test("wrappedCommandIndex resolves through nested wrappers", () => {
    assert.equal(wrappedCommandIndex(tokenize("sudo timeout 5 ls -la")), 3);
});

test("wrappedCommandIndex honors a custom wrapper set", () => {
    const tokens = tokenize("my-wrapper ls");
    assert.equal(wrappedCommandIndex(tokens), 0);
    assert.equal(wrappedCommandIndex(tokens, new Set(["my-wrapper"])), 1);
});
