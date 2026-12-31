import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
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
    return { root, workspace, clock, receipts, scope, open };
}

test("a file change with no reply stays on record, and says whether its path has changed since", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-"));
    const { workspace, clock, receipts, scope, open } = fixture(directory.path);
    const edited = path.join(workspace, "edited.txt");
    const created = path.join(workspace, "created.txt");
    writeFileSync(edited, "before");

    await open("append_file", { path: edited, content: "x" });
    const since = () => receipts.unconfirmed(scope).map(({ paths }) => paths.map((entry) => entry.since));
    assert.deepEqual(since(), [["unchanged"]]);
    writeFileSync(edited, "beforex");
    assert.deepEqual(since(), [["changed"]]);

    // A path that did not exist is compared as absent, not as unknown.
    clock.now += 1000;
    await open("write_file", { path: created, content: "new" });
    assert.deepEqual(since(), [["changed"], ["unchanged"]]);

    // Another conversation, role or workspace is never shown it.
    for (const other of [{ conversationKey: "conversation-b" }, { role: "explorer" }, { workspace: `${workspace}-other` }]) {
        assert.deepEqual(receipts.unconfirmed({ ...scope, ...other }), []);
    }
});

test("a known outcome closes its own record, and only a success answers for earlier ones on the same path", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-settle-"));
    const { workspace, clock, receipts, scope, open } = fixture(directory.path);
    const target = path.join(workspace, "a.txt");
    const other = path.join(workspace, "b.txt");
    const tools = () => receipts.unconfirmed(scope).map(({ tool }) => tool);
    await open("append_file", { path: target, content: "lost" });
    clock.now += 1000;
    await open("move_file", { source: target, destination: other });

    clock.now += 1000;
    const refused = await open("write_file", { path: target, content: "refused" });
    refused?.settle(false);
    assert.deepEqual(tools(), ["append_file", "move_file"]);

    const written = await open("write_file", { path: target, content: "written" });
    written?.settle(true);
    // The move also touched another path, which this write says nothing about.
    assert.deepEqual(tools(), ["move_file"]);
});

test("records are bounded, expire after a day, and never cover a path outside the workspace", async () => {
    using directory = mkdtempDisposableSync(path.join(tmpdir(), "autodev-file-receipts-bounds-"));
    const { root, workspace, clock, receipts, scope, open } = fixture(directory.path);
    assert.equal(await open("write_file", { path: path.join(root, "outside.txt"), content: "x" }), null);

    for (let index = 0; index < 70; index += 1) {
        clock.now += 1;

        await open("write_file", { path: path.join(workspace, `${String(index)}.txt`), content: "x" });
    }
    const kept = receipts.unconfirmed(scope);
    assert.equal(kept.length, 64);
    assert.equal(kept[0]?.paths[0]?.path, path.join(workspace, "6.txt"));
    clock.now += DAY_MS;
    assert.deepEqual(receipts.unconfirmed(scope), []);

    // A conversation that never returns leaves nothing behind once its records expire.
    const receiptRoot = path.join(autodevRunDirectory({ HOME: root }), "file-change-receipts");
    const abandoned = await snapshotFilesystemMutation(workspace, "write_file", { path: path.join(workspace, "gone.txt"), content: "x" });
    assert.ok(abandoned);
    receipts.open({ ...scope, conversationKey: "abandoned" }, abandoned);
    clock.now += DAY_MS;
    const change = receipts.open({ ...scope, conversationKey: "later" }, abandoned);
    assert.equal(readdirSync(receiptRoot).length, 1);
    change?.settle(true);
    assert.deepEqual(readdirSync(receiptRoot), []);
});
