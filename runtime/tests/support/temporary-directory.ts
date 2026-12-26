import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

/**
A private temporary directory that the test removes when it finishes.

Every temporary directory a test creates is one the test owns, and a test
that leaves it behind grows the machine's temporary directory at the rate
the suites run. The removal is registered with the test context here, so
every path out of a test removes the directory: a passing test, a failed
assertion and an early return alike. A test that creates a directory
without this owner is the defect this owner exists to remove.
*/
export function temporaryDirectory(t: TestContext, prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    t.after(() => {
        rmSync(directory, { recursive: true, force: true });
        assert.equal(existsSync(directory), false, "the temporary directory must be gone when the test finishes");
    });
    return directory;
}
