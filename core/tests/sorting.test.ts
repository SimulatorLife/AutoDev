import assert from "node:assert/strict";
import test from "node:test";

import { compareStrings } from "../src/shared/sorting.ts";

/**
The one owner of "how two strings compare" in code-unit order.

A canonical hash computed over sorted keys, a policy that picks the
lexicographically first legal action, and a manifest whose keys are
compared field by field all read the order a sort produced. These tests
hold the single owner to that order, and -- the part that is easy to
break -- to the fact that it does not depend on the machine's locale.
*/
test("equal strings compare equal", () => {
    assert.equal(compareStrings("", ""), 0);
    assert.equal(compareStrings("alpha", "alpha"), 0);
});

test("a smaller string sorts before a larger one", () => {
    assert.equal(compareStrings("alpha", "beta"), -1);
    assert.equal(compareStrings("beta", "alpha"), 1);
    assert.equal(compareStrings("", "a"), -1);
    assert.equal(compareStrings("a", ""), 1);
});

test("a prefix sorts before the longer string that extends it", () => {
    assert.equal(compareStrings("alpha", "alphabet"), -1);
    assert.equal(compareStrings("alphabet", "alpha"), 1);
});

test("the order is code-unit, so it does not depend on the host's locale", () => {
    // A locale-aware collator orders "a" before "B" because it compares the
    // letters' primary weights first. Code-unit order compares the code
    // points, so the uppercase letter sorts first. A hash computed over
    // sorted keys would otherwise differ between two machines reading the
    // same manifest.
    assert.equal(compareStrings("a", "B"), 1);
    assert.equal(compareStrings("B", "a"), -1);
    assert.deepEqual(["b", "A", "a", "B"].sort(compareStrings), ["A", "B", "a", "b"]);
});

test("the order this owner produces is the order a default sort produced", () => {
    // These values are the ones the playtesting role catalogues are sorted by,
    // and the expected array is the order `Array#sort()` produced for them
    // before the comparison was written down. The order the sort produced
    // reaches a canonical hash, so it cannot change without changing every
    // hash that already exists.
    const values = ["playtest.wait", "playtest.activeRuns", "playtest.cancel", "playtest.readEpisode", "playtest.lookupRequest"];
    assert.deepEqual([...values].sort(compareStrings), [
        "playtest.activeRuns",
        "playtest.cancel",
        "playtest.lookupRequest",
        "playtest.readEpisode",
        "playtest.wait"
    ]);
});
