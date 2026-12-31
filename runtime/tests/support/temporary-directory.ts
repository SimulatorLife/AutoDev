import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

function makeDirectoryTreeWritable(directory: string): void {
    const info = lstatSync(directory, { throwIfNoEntry: false });
    if (!info?.isDirectory() || info.isSymbolicLink()) return;
    chmodSync(directory, (info.mode & 0o777) | 0o700);
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isDirectory()) makeDirectoryTreeWritable(path.join(directory, entry.name));
    }
}

/**
Remove a test-owned directory containing a sealed Runtime generation.
Directory permissions are restored without following dependency symlinks.
*/
export function removeReadOnlyTemporaryDirectory(directory: string): void {
    makeDirectoryTreeWritable(directory);
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

/**
A private temporary directory that the test removes when it finishes.

Every temporary directory a test creates is one the test owns, and a test
that leaves it behind grows the machine's temporary directory at the rate
the suites run. The removal is registered with the test context here, so
every path out of a test removes the directory: a passing test, a failed
assertion and an early return alike. A test that creates a directory
without this owner is the defect this owner exists to remove.
*/
export function temporaryDirectory(t: TestContext, prefix: string, options?: { readonly isReadOnlyTree?: boolean }): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    t.after(() => {
        if (options?.isReadOnlyTree) removeReadOnlyTemporaryDirectory(directory);
        else rmSync(directory, { recursive: true, force: true });
        assert.equal(existsSync(directory), false, "the temporary directory must be gone when the test finishes");
    });
    return directory;
}
