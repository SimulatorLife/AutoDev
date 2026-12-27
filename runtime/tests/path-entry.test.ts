import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { isPathEntryPresent } from "../src/shared/path-entry.ts";
import { temporaryDirectory } from "./support/temporary-directory.ts";

test("isPathEntryPresent reports files and directories and rejects missing paths", (t) => {
    const directory = temporaryDirectory(t, "autodev-path-entry-");
    const filePath = path.join(directory, "file");
    const childDirectory = path.join(directory, "directory");
    writeFileSync(filePath, "");
    mkdirSync(childDirectory);

    assert.equal(isPathEntryPresent(filePath), true);
    assert.equal(isPathEntryPresent(childDirectory), true);
    assert.equal(isPathEntryPresent(path.join(directory, "missing")), false);

    if (process.platform === "win32") return;
    const linkPath = path.join(directory, "dangling-link");
    symlinkSync("missing-target", linkPath);
    assert.equal(isPathEntryPresent(linkPath), true);
});
