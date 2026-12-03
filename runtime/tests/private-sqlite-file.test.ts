import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { OpencliExecutionStore } from "../src/providers/opencli-executions.ts";
import { SessionAffinityHistory } from "../src/router/session-affinity-history.ts";
import { ensurePrivateSqliteFile } from "../src/shared/private-service-files.ts";

function scratch(t: test.TestContext): string {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-private-sqlite-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

test("ensurePrivateSqliteFile creates a private directory and file", (t) => {
    const directory = path.join(scratch(t), "state");
    const file = ensurePrivateSqliteFile(directory, "store.sqlite", "Test store");
    assert.equal(file, path.join(directory, "store.sqlite"));
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(ensurePrivateSqliteFile(directory, "store.sqlite", "Test store"), file);
});

test("ensurePrivateSqliteFile refuses redirected, shared or permissive files", (t) => {
    const directory = scratch(t);
    const outside = path.join(directory, "outside");
    writeFileSync(outside, "", { mode: 0o600 });

    symlinkSync(outside, path.join(directory, "linked.sqlite"));
    assert.throws(() => ensurePrivateSqliteFile(directory, "linked.sqlite", "Test store"), { code: "ELOOP" });

    linkSync(outside, path.join(directory, "hard.sqlite"));
    assert.throws(() => ensurePrivateSqliteFile(directory, "hard.sqlite", "Test store"), /Test store must be a private owned file/);

    writeFileSync(path.join(directory, "open.sqlite"), "");
    chmodSync(path.join(directory, "open.sqlite"), 0o644);
    assert.throws(() => ensurePrivateSqliteFile(directory, "open.sqlite", "Test store"), /Test store must be a private owned file/);

    writeFileSync(path.join(directory, "wal.sqlite-wal"), "");
    chmodSync(path.join(directory, "wal.sqlite-wal"), 0o644);
    assert.throws(() => ensurePrivateSqliteFile(directory, "wal.sqlite", "Test store"), /wal\.sqlite-wal/);
});

test("both durable SQLite stores enforce the shared private-file boundary", (t) => {
    const directory = scratch(t);
    for (const name of ["sessions.sqlite", "executions.sqlite"]) {
        writeFileSync(path.join(directory, name), "");
        chmodSync(path.join(directory, name), 0o644);
    }
    assert.throws(() => new SessionAffinityHistory(directory), /Router session history must be a private owned file/);
    assert.throws(() => new OpencliExecutionStore(directory), /OpenCLI execution store must be a private owned file/);
});
