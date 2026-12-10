import assert from "node:assert/strict";
import test from "node:test";

import { qualificationVerdict } from "../src/control-api/qualification.ts";

/**
The verdict a run reaches.

The precedence is the contract a report's reader relies on: a broken capability
always wins, because a report that says `blocked` while something is actually
broken sends the operator after the wrong thing. `blocked` outranks `untested`,
`untested` outranks `unsupported`, and only a run with none of them passes.
*/
test("a failed check outranks every other verdict", () => {
    assert.equal(qualificationVerdict(["passed", "blocked", "untested", "unsupported", "failed"]), "failed");
    assert.equal(qualificationVerdict(["failed"]), "failed");
});

test("blocked outranks untested and unsupported", () => {
    assert.equal(qualificationVerdict(["passed", "untested", "unsupported", "blocked"]), "blocked");
    assert.equal(qualificationVerdict(["blocked", "untested"]), "blocked");
});

test("untested outranks unsupported, and unsupported outranks a pass", () => {
    assert.equal(qualificationVerdict(["passed", "unsupported", "untested"]), "untested");
    assert.equal(qualificationVerdict(["passed", "unsupported"]), "unsupported");
});

test("a run that produced no failing verdict passes, including an empty one", () => {
    assert.equal(qualificationVerdict(["passed", "passed"]), "passed");
    assert.equal(qualificationVerdict([]), "passed");
});
