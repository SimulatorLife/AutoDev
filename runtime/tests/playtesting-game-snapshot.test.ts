/**
Snapshots of a game: what they hold, what they refuse, and that the
operator's checkout is only ever read.
*/
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";

import { GameSnapshotError, type GameSnapshotFailure } from "../src/playtesting/game-session/index.ts";
import { type GameSnapshotRequest, materializeGameSnapshot, pruneGameSnapshots } from "../src/playtesting/game-session/snapshot.ts";
import { fixtureGit, gameRepository, temporaryDirectory, writeFixtureFiles } from "./support/game-session.ts";

const failure = (code: GameSnapshotFailure) => (error: unknown) => error instanceof GameSnapshotError && error.code === code;

function snapshotter(t: TestContext, workspace: string) {
    const root = path.join(temporaryDirectory(t), "p");
    return {
        root,
        async take(source: GameSnapshotRequest["source"], options: Partial<GameSnapshotRequest> = {}) {
            const snapshot = await materializeGameSnapshot({ workspace, source, root, ...options });
            t.after(() => snapshot.release());
            return snapshot;
        }
    };
}

test("a commit snapshot holds HEAD's tracked files; a working-tree snapshot adds what is not ignored", async (t) => {
    const workspace = gameRepository(t, { ".gitignore": "ignored/\n", "index.html": "committed", "src/game.js": "1" });
    writeFixtureFiles(workspace, { "index.html": "edited", "new.js": "2", "ignored/cache.js": "3" });
    const head = fixtureGit(workspace, "rev-parse", "HEAD");
    const index = readFileSync(path.join(workspace, ".git", "index"));
    const { take } = snapshotter(t, workspace);

    const commit = await take("commit");
    assert.deepEqual(commit.paths, [".gitignore", "index.html", "src/game.js"]);
    assert.equal(readFileSync(path.join(commit.tree, "index.html"), "utf8"), "committed");
    assert.deepEqual([commit.identity.source, commit.identity.commit, commit.identity.dirty], ["commit", head, false]);

    const working = await take("working-tree");
    assert.deepEqual(working.paths, [".gitignore", "index.html", "new.js", "src/game.js"]);
    assert.equal(readFileSync(path.join(working.tree, "index.html"), "utf8"), "edited");
    assert.deepEqual([working.identity.commit, working.identity.dirty, working.identity.fileCount], [head, true, 4]);
    assert.notEqual(working.identity.contentDigest, commit.identity.contentDigest);

    assert.deepEqual(readFileSync(path.join(workspace, ".git", "index")), index);
    assert.equal(readFileSync(path.join(workspace, "index.html"), "utf8"), "edited");
});

test("a snapshot never holds credential files, tracked or not", async (t) => {
    const files = { ".env": "A=1", "app/.env.local": "B=2", "app/.ENV.Production": "C=3", ".npmrc": "token", ".netrc": "x", "home/.ssh/key": "k" };
    const workspace = gameRepository(t, { "index.html": "", ...files });
    const { take } = snapshotter(t, workspace);
    for (const source of ["commit", "working-tree"] as const) {
        const snapshot = await take(source);
        assert.deepEqual(snapshot.paths, ["index.html"], source);
        assert.equal(snapshot.identity.omittedCount, Object.keys(files).length, source);
        assert.ok(snapshot.omitted.every((entry) => entry.reason === "credential-file"));
    }
});

test("links that could leave the snapshot are omitted, links inside it are kept", async (t) => {
    const workspace = gameRepository(t, { "assets/a.png": "a" });
    symlinkSync("assets/a.png", path.join(workspace, "inside.png"));
    symlinkSync("/etc/hosts", path.join(workspace, "absolute"));
    symlinkSync("../../outside", path.join(workspace, "assets", "above"));
    symlinkSync("..", path.join(workspace, "parent"));
    fixtureGit(workspace, "add", "--all");
    fixtureGit(workspace, "commit", "--quiet", "--message=links");
    const { take } = snapshotter(t, workspace);
    for (const source of ["commit", "working-tree"] as const) {
        const snapshot = await take(source);
        assert.deepEqual(snapshot.paths, ["assets/a.png", "inside.png"], source);
        assert.deepEqual(snapshot.omitted.map((entry) => entry.path).toSorted(compareStrings), ["absolute", "assets/above", "parent"]);
        assert.ok(snapshot.omitted.every((entry) => entry.reason === "link-leaves-snapshot"));
    }
});

test("a snapshot is read-only and reused for the same content", async (t) => {
    const workspace = gameRepository(t, { "index.html": "x", "run.sh": "#!/bin/sh\n" });
    chmodSync(path.join(workspace, "run.sh"), 0o755);
    const { take, root } = snapshotter(t, workspace);
    const first = await take("working-tree");
    const second = await take("working-tree");
    assert.equal(first.tree, second.tree);
    assert.equal(readdirSync(path.join(root, "snapshots")).length, 1);
    assert.deepEqual(readdirSync(path.join(root, "staging")), []);
    assert.equal(lstatSync(path.join(first.tree, "index.html")).mode & 0o777, 0o400);
    assert.equal(lstatSync(path.join(first.tree, "run.sh")).mode & 0o777, 0o500);
    assert.equal(lstatSync(first.tree).mode & 0o222, 0);
});

test("files that change during the copy are copied again until the tree holds still", async (t) => {
    const workspace = gameRepository(t, { "a.js": "1", "b.js": "1", "gone.js": "1" });
    const { take } = snapshotter(t, workspace);
    let passes = 0;
    const settled = await take("working-tree", {
        afterCopyPass() {
            passes += 1;
            if (passes === 1) {
                writeFileSync(path.join(workspace, "a.js"), "2");
                writeFileSync(path.join(workspace, "late.js"), "2");
                rmSync(path.join(workspace, "gone.js"));
            }
            return Promise.resolve();
        }
    });
    assert.deepEqual(settled.paths, ["a.js", "b.js", "late.js"]);
    assert.equal(readFileSync(path.join(settled.tree, "a.js"), "utf8"), "2");

    let edits = 0;
    await assert.rejects(
        take("working-tree", {
            afterCopyPass() {
                edits += 1;
                writeFileSync(path.join(workspace, "a.js"), "x".repeat(edits + 2));
                return Promise.resolve();
            }
        }),
        failure("snapshot-unstable")
    );
});

test("file-count and byte caps, a missing commit and a directory that is no checkout root are typed failures", async (t) => {
    const workspace = gameRepository(t, { "a.js": "1234", "nested/b.js": "1234" });
    const { take, root } = snapshotter(t, workspace);
    for (const source of ["commit", "working-tree"] as const) {
        await assert.rejects(take(source, { bounds: { maxFiles: 1, maxBytes: 1000 } }), failure("snapshot-too-large"));
        await assert.rejects(take(source, { bounds: { maxFiles: 10, maxBytes: 7 } }), failure("snapshot-too-large"));
    }
    await assert.rejects(take("commit", { workspace: path.join(workspace, "nested") }), failure("not-a-repository"));
    await assert.rejects(take("commit", { workspace: temporaryDirectory(t) }), failure("not-a-repository"));
    const empty = temporaryDirectory(t);
    fixtureGit(empty, "init", "--quiet");
    await assert.rejects(take("commit", { workspace: empty }), failure("no-commit"));
    // A refused copy leaves nothing behind.
    assert.deepEqual(readdirSync(path.join(root, "staging")), []);
});

test("a repository's hooks and content filters do not run", async (t) => {
    const workspace = gameRepository(t, { ".gitattributes": "*.dat filter=evil\n", "a.dat": "raw" });
    const ran = path.join(workspace, ".git", "ran");
    fixtureGit(workspace, "config", "filter.evil.smudge", `touch '${ran}' && cat`);
    fixtureGit(workspace, "config", "filter.evil.clean", `touch '${ran}' && cat`);
    fixtureGit(workspace, "config", "filter.evil.required", "true");
    mkdirSync(path.join(workspace, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(workspace, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    const { take } = snapshotter(t, workspace);
    const snapshot = await take("commit");
    assert.equal(readFileSync(path.join(snapshot.tree, "a.dat"), "utf8"), "raw");
    assert.equal(existsSync(ran), false);
});

test("pruning removes unused snapshots and spares the ones in use", async (t) => {
    const workspace = gameRepository(t, { "index.html": "0" });
    const { take, root } = snapshotter(t, workspace);
    const held = await take("working-tree");
    for (let version = 1; version < 4; version += 1) {
        writeFileSync(path.join(workspace, "index.html"), String(version));
        const snapshot = await take("working-tree");
        snapshot.release();
    }
    await pruneGameSnapshots(root, 1);
    assert.equal(readdirSync(path.join(root, "snapshots")).length, 2);
    assert.ok(existsSync(path.join(held.tree, "index.html")));
    held.release();
    await pruneGameSnapshots(root, 0);
    assert.deepEqual(readdirSync(path.join(root, "snapshots")), []);
});
