import assert from "node:assert/strict";
import {
    linkSync,
    mkdirSync,
    mkdtempDisposableSync,
    readdirSync,
    realpathSync,
    renameSync,
    symlinkSync,
    truncateSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { FileChangeReceipts } from "../src/mcp/file-change-receipts.ts";
import { autodevRunDirectory } from "../src/shared/autodev-home.ts";
import { snapshotFilesystemMutation } from "../src/telemetry/change-attribution-ledger.ts";

const DAY_MS = 24 * 60 * 60_000;

function fixture(directory: string) {
    const root = realpathSync(directory);
    const workspace = path.join(root, "project");
    mkdirSync(workspace);
    const clock = { now: Date.parse("2026-12-31T00:00:00.000Z") };
    const receipts = new FileChangeReceipts({ HOME: root }, () => clock.now);
    const scope = { conversationKey: "conversation-a", role: "orchestrator", workspace };
    const open = async (tool: string, arguments_: Record<string, unknown>) => {
        const snapshot = await snapshotFilesystemMutation(workspace, tool, arguments_);
        assert.ok(snapshot);
        return receipts.open(scope, snapshot);
    };
    const listed = () => receipts.unconfirmed(scope).unconfirmedFileChanges ?? [];
    return { root, workspace, clock, receipts, scope, open, listed };
}

test("a file change with no reply stays on record, and says whether its path has changed since", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-"));
    const { workspace, clock, receipts, scope, open, listed } = fixture(directory.path);
    const edited = path.join(workspace, "edited.txt");
    const created = path.join(workspace, "created.txt");
    writeFileSync(edited, "before");

    await open("append_file", { path: edited, content: "x" });
    const since = () => listed().map(({ paths }) => paths.map((entry) => entry.since));
    assert.deepEqual(since(), [["unchanged"]]);
    writeFileSync(edited, "beforex");
    assert.deepEqual(since(), [["changed"]]);

    // A path that did not exist is compared as absent, not as unknown.
    clock.now += 1000;
    await open("write_file", { path: created, content: "new" });
    assert.deepEqual(since(), [["changed"], ["unchanged"]]);

    // Another conversation, role or workspace is never shown it.
    for (const other of [{ conversationKey: "conversation-b" }, { role: "explorer" }, { workspace: `${workspace}-other` }]) {
        assert.deepEqual(receipts.unconfirmed({ ...scope, ...other }), {});
    }
});

test("a known outcome closes its own record and no other", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-settle-"));
    const { workspace, clock, open, listed } = fixture(directory.path);
    const target = path.join(workspace, "a.txt");
    const tools = () => listed().map(({ tool }) => tool);
    // Both start in the same millisecond, on the same path.
    const answered = await open("write_file", { path: target, content: "answered" });
    await open("append_file", { path: target, content: "lost" });
    answered?.settle();
    assert.deepEqual(tools(), ["append_file"]);

    clock.now += 1000;
    const later = await open("write_file", { path: target, content: "later" });
    later?.settle();
    assert.deepEqual(tools(), ["append_file"], "a later success does not show the lost change applied");
});

test("a path that leads out of the workspace is never compared", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-redirect-"));
    const { root, workspace, open, listed } = fixture(directory.path);
    const outside = path.join(root, "outside");
    const inside = path.join(workspace, "folder");
    mkdirSync(outside);
    mkdirSync(inside);
    writeFileSync(path.join(outside, "file.txt"), "private");
    writeFileSync(path.join(inside, "file.txt"), "before");
    linkSync(path.join(outside, "file.txt"), path.join(workspace, "hard.txt"));
    symlinkSync(path.join(outside, "file.txt"), path.join(workspace, "soft.txt"));
    await open("append_file", { path: path.join(inside, "file.txt"), content: "x" });
    await open("append_file", { path: path.join(workspace, "hard.txt"), content: "x" });
    await open("append_file", { path: path.join(workspace, "soft.txt"), content: "x" });
    const since = () => listed().flatMap(({ paths }) => paths.map((entry) => [path.basename(entry.path), entry.since]));
    const before = Object.fromEntries(since());
    assert.equal(before["file.txt"], "unchanged");
    assert.equal(before["hard.txt"], "unobserved");
    assert.notEqual(before["soft.txt"], "unchanged");

    renameSync(inside, path.join(workspace, "moved"));
    symlinkSync(outside, inside);
    for (const [name, state] of since()) assert.equal(state, "unobserved", name);
});

test("a workspace that is no longer the directory it was is never compared", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-root-"));
    const { root, workspace, open, listed } = fixture(directory.path);
    const target = path.join(workspace, "file.txt");
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    for (const folder of [workspace, outside]) writeFileSync(path.join(folder, "file.txt"), "same");
    await open("append_file", { path: target, content: "x" });
    const since = () => listed()[0]?.paths[0]?.since;
    assert.equal(since(), "unchanged");

    const original = path.join(root, "original");
    renameSync(workspace, original);
    symlinkSync(outside, workspace);
    assert.equal(since(), "unobserved", "a link in its place");
    unlinkSync(workspace);
    renameSync(outside, workspace);
    assert.equal(since(), "unobserved", "another directory in its place");
    renameSync(workspace, outside);
    renameSync(original, workspace);
    assert.equal(since(), "unchanged", "the same directory again");
});

test("a file the tools may not read, or too large to read, is never compared", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-denied-"));
    const { workspace, open, listed } = fixture(directory.path);
    const expected = { ".env": "unobserved", ".env.local": "unobserved", ".env.example": "unchanged", "large.bin": "unobserved" };
    for (const name of Object.keys(expected)) {
        const file = path.join(workspace, name);
        writeFileSync(file, "value");
        if (name === "large.bin") truncateSync(file, 16 * 1024 * 1024 + 1);
        await open("append_file", { path: file, content: "x" });
    }
    const states = listed().flatMap(({ paths }) => paths.map((entry) => [path.basename(entry.path), entry.since]));
    assert.deepEqual(Object.fromEntries(states), expected);
});

test("a known outcome removes nothing through a replaced directory", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-settle-link-"));
    const { root, workspace, open } = fixture(directory.path);
    const change = await open("write_file", { path: path.join(workspace, "a.txt"), content: "x" });
    const receiptRoot = path.join(autodevRunDirectory({ HOME: root }), "file-change-receipts");
    const [name = ""] = readdirSync(receiptRoot);
    const elsewhere = path.join(root, "elsewhere");
    renameSync(path.join(receiptRoot, name), elsewhere);
    symlinkSync(elsewhere, path.join(receiptRoot, name));
    change?.settle();
    assert.equal(readdirSync(elsewhere).length, 1);
});

test("records are read and removed only in the private directory", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-private-"));
    const { root, workspace, clock, receipts, scope, open, listed } = fixture(directory.path);
    await open("write_file", { path: path.join(workspace, "a.txt"), content: "x" });
    const receiptRoot = path.join(autodevRunDirectory({ HOME: root }), "file-change-receipts");
    const [name = ""] = readdirSync(receiptRoot);
    const elsewhere = path.join(root, "elsewhere");
    renameSync(path.join(receiptRoot, name), elsewhere);
    symlinkSync(elsewhere, path.join(receiptRoot, name));
    clock.now += 2 * DAY_MS;
    assert.deepEqual(listed(), []);
    const snapshot = await snapshotFilesystemMutation(workspace, "write_file", { path: path.join(workspace, "b.txt"), content: "x" });
    assert.ok(snapshot);
    receipts.open({ ...scope, conversationKey: "other" }, snapshot);
    assert.equal(readdirSync(elsewhere).length, 1, "an expired record behind a link is left alone");
});

test("records are bounded, expire after a day, and never cover a path outside the workspace", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-bounds-"));
    const { root, workspace, clock, receipts, scope, open, listed } = fixture(directory.path);
    assert.equal(await open("write_file", { path: path.join(root, "outside.txt"), content: "x" }), null);

    for (let index = 0; index < 70; index += 1) {
        clock.now += 1;

        await open("write_file", { path: path.join(workspace, `${String(index)}.txt`), content: "x" });
    }
    const kept = listed();
    assert.equal(receipts.unconfirmed(scope).hasDroppedFileChanges, true, "a short list says it is short");
    assert.equal(kept.length, 64);
    assert.equal(kept[0]?.paths[0]?.path, path.join(workspace, "6.txt"));
    clock.now += DAY_MS;
    assert.deepEqual(receipts.unconfirmed(scope), {});

    // A conversation that never returns leaves nothing behind once its records expire.
    const receiptRoot = path.join(autodevRunDirectory({ HOME: root }), "file-change-receipts");
    const abandoned = await snapshotFilesystemMutation(workspace, "write_file", { path: path.join(workspace, "gone.txt"), content: "x" });
    assert.ok(abandoned);
    receipts.open({ ...scope, conversationKey: "abandoned" }, abandoned);
    clock.now += DAY_MS;
    const change = receipts.open({ ...scope, conversationKey: "later" }, abandoned);
    assert.equal(readdirSync(receiptRoot).length, 1);
    change?.settle();
    assert.deepEqual(readdirSync(receiptRoot), []);
});
