import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { commitJsonObjectSnapshotSync, JsonConfigConflictError, readJsonObjectSnapshotSync } from "../src/files/index.ts";

function withTemporaryDirectory(body: (directory: string) => void): void {
    const directory = mkdtempSync(path.join(tmpdir(), "autodev-json-reconcile-"));
    try {
        body(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

test("optimistic JSON config reconciliation creates with 0600, skips no-op writes, and preserves malformed files", () => {
    withTemporaryDirectory((directory) => {
        const filePath = path.join(directory, "nested", "config.json");
        const initial = readJsonObjectSnapshotSync(filePath, "Test config");
        assert.deepEqual(initial, { exists: false, fingerprint: null, mode: null, value: undefined });

        const firstWrite = commitJsonObjectSnapshotSync({
            filePath,
            snapshot: initial,
            nextObject: { a: 1 },
            changed: true,
            mode: 0o600,
            parentMode: 0o700
        });
        assert.equal(firstWrite.written, true);
        assert.equal(statSync(filePath).mode & 0o777, 0o600);
        assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), { a: 1 });

        // Pin mtime to an older timestamp and prove a no-op commit does not rewrite the file.
        const pinnedTime = new Date("2025-01-01T00:00:00.000Z");
        utimesSync(filePath, pinnedTime, pinnedTime);
        const beforeStat = statSync(filePath);
        const snapshot = readJsonObjectSnapshotSync(filePath, "Test config");
        const secondWrite = commitJsonObjectSnapshotSync({
            filePath,
            snapshot,
            nextObject: { a: 1 },
            changed: false,
            mode: 0o600
        });
        assert.equal(secondWrite.written, false);
        const afterStat = statSync(filePath);
        assert.equal(afterStat.ino, beforeStat.ino);
        assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);

        // Mode-0644 config with semantically unchanged JSON is repaired to 0600 while retaining exact bytes.
        const customFormatting = '{"a":1}\n';
        writeFileSync(filePath, customFormatting);
        chmodSync(filePath, 0o644);
        assert.equal(statSync(filePath).mode & 0o777, 0o644);
        const wideSnapshot = readJsonObjectSnapshotSync(filePath, "Test config");
        assert.equal(wideSnapshot.mode, 0o644);
        const modeRepair = commitJsonObjectSnapshotSync({
            filePath,
            snapshot: wideSnapshot,
            nextObject: { a: 1 },
            changed: false,
            mode: 0o600
        });
        assert.equal(modeRepair.written, true);
        assert.equal(statSync(filePath).mode & 0o777, 0o600);
        assert.equal(readFileSync(filePath, "utf8"), customFormatting);

        // Concurrent edit detected before a mode-only repair fails with JsonConfigConflictError instead of clobbering.
        chmodSync(filePath, 0o644);
        const repairSnapshot = readJsonObjectSnapshotSync(filePath, "Test config");
        const concurrentEdit = '{"a":2}\n';
        assert.throws(
            () =>
                commitJsonObjectSnapshotSync({
                    filePath,
                    snapshot: repairSnapshot,
                    nextObject: { a: 1 },
                    changed: false,
                    mode: 0o600,
                    beforeWrite: () => writeFileSync(filePath, concurrentEdit)
                }),
            JsonConfigConflictError
        );
        assert.equal(readFileSync(filePath, "utf8"), concurrentEdit);

        // Malformed JSON and non-object JSON throw without modifying the file.
        writeFileSync(filePath, "{ malformed");
        assert.throws(() => readJsonObjectSnapshotSync(filePath, "Test config"), /Test config is not readable JSON/u);
        assert.equal(readFileSync(filePath, "utf8"), "{ malformed");

        writeFileSync(filePath, "[]");
        assert.throws(() => readJsonObjectSnapshotSync(filePath, "Test config"), /Test config is not a JSON object/u);
        assert.equal(readFileSync(filePath, "utf8"), "[]");
    });
});

test("optimistic JSON config reconciliation detects concurrent create and concurrent edit without clobbering operator changes", () => {
    withTemporaryDirectory((directory) => {
        // 1. Concurrent create: file was absent when planned, created by operator before apply.
        const createdPath = path.join(directory, "created.json");
        const absentSnapshot = readJsonObjectSnapshotSync(createdPath, "Test config");
        const operatorCreated = '{"operator":"created"}\n';
        assert.throws(
            () =>
                commitJsonObjectSnapshotSync({
                    filePath: createdPath,
                    snapshot: absentSnapshot,
                    nextObject: { managed: true },
                    changed: true,
                    beforeWrite: () => writeFileSync(createdPath, operatorCreated)
                }),
            JsonConfigConflictError
        );
        assert.equal(readFileSync(createdPath, "utf8"), operatorCreated);

        // 2. Concurrent edit: existing file modified by operator after snapshot read and before apply.
        const existingPath = path.join(directory, "existing.json");
        writeFileSync(existingPath, '{"version":1}\n');
        const existingSnapshot = readJsonObjectSnapshotSync(existingPath, "Test config");
        const operatorEdited = '{"version":1,"operator":"edited"}\n';
        assert.throws(
            () =>
                commitJsonObjectSnapshotSync({
                    filePath: existingPath,
                    snapshot: existingSnapshot,
                    nextObject: { version: 1, managed: true },
                    changed: true,
                    beforeWrite: () => writeFileSync(existingPath, operatorEdited)
                }),
            JsonConfigConflictError
        );
        assert.equal(readFileSync(existingPath, "utf8"), operatorEdited);
    });
});
