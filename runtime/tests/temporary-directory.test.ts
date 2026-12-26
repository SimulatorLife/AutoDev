import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import { temporaryDirectory } from "./support/temporary-directory.ts";

test("a temporary directory exists for the test and is gone when the test finishes", async (t) => {
    const directory = temporaryDirectory(t, "autodev-temporary-directory-");
    assert.equal(existsSync(directory), true);
    // The owner removes the directory when the test finishes and proves it
    // is gone; this hook runs after that one and proves the same fact from
    // the test's side.
    t.after(() => {
        assert.equal(existsSync(directory), false, "the temporary directory must be gone when the test finishes");
    });
});
