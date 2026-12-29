import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    arePathsOverlapping,
    isPathWithin,
    resolveExistingPhysicalDirectory,
    resolveExistingPhysicalPath,
    resolveObservationalPath,
    resolvePathWithExistingAncestor
} from "../../src/files/path-containment.ts";

/**
The one owner of lexical "this path stays beneath that root" and explicit
physical/ancestor/observational path resolution.
*/
test("the root itself and its descendants are within the root", () => {
    assert.equal(isPathWithin("/a/b", "/a/b"), true);
    assert.equal(isPathWithin("/a/b", "/a/b/"), true);
    assert.equal(isPathWithin("/a/b", "/a/b/c/d.json"), true);
    assert.equal(isPathWithin("/a/b", "/a/b/..c"), true, "a child named ..c");
});

test("a sibling that shares a name prefix is not within the root", () => {
    assert.equal(isPathWithin("/a/b", "/a/bc"), false);
});

test("a path that climbs out of the root is not within it", () => {
    assert.equal(isPathWithin("/a/b", "/a"), false);
    assert.equal(isPathWithin("/a/b", "/a/b/../c"), false);
    assert.equal(isPathWithin("/a/b", "/x/y"), false);
});

test("Windows drive and case-insensitive lexical containment rejects cross-drive and prefix siblings", () => {
    assert.equal(isPathWithin(String.raw`C:\Users\Dev\Repo`, String.raw`c:\users\dev\repo\src\index.ts`, { platform: "win32" }), true);
    assert.equal(isPathWithin(String.raw`C:\Users\Dev\Repo`, String.raw`C:\Users\Dev\Repo2\src\index.ts`, { platform: "win32" }), false);
    assert.equal(isPathWithin(String.raw`C:\Users\Dev\Repo`, String.raw`D:\Users\Dev\Repo\src\index.ts`, { platform: "win32" }), false);
    assert.equal(arePathsOverlapping(String.raw`C:\Users\Dev\Repo`, String.raw`c:\users\dev\repo\sub`, { platform: "win32" }), true);
    assert.equal(arePathsOverlapping(String.raw`C:\Users\Dev\Repo`, String.raw`D:\Users\Dev\Repo`, { platform: "win32" }), false);
});

test("relative paths are compared after resolution against the working directory", () => {
    assert.equal(isPathWithin("root", path.join("root", "child")), true);
    assert.equal(isPathWithin("root", path.join("root", "..", "other")), false);
});

test("resolveExistingPhysicalPath and resolveExistingPhysicalDirectory fail closed on missing, dangling, file, or leaf-symlink targets", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-existing-physical-"));
    const base = realpathSync(root.path);
    const directory = path.join(base, "directory");
    const alias = path.join(base, "alias");
    const file = path.join(base, "file.txt");
    const dangling = path.join(base, "dangling");
    mkdirSync(directory);
    symlinkSync(directory, alias);
    writeFileSync(file, "ok");
    symlinkSync(path.join(base, "missing-target"), dangling);

    assert.equal(resolveExistingPhysicalPath(alias), directory);
    assert.equal(resolveExistingPhysicalDirectory(alias), directory);
    assert.equal(resolveExistingPhysicalPath(file), file);

    assert.throws(
        () => resolveExistingPhysicalDirectory(file),
        (error: NodeJS.ErrnoException) => error.code === "ENOTDIR"
    );
    assert.throws(
        () => resolveExistingPhysicalDirectory(alias, { rejectLeafSymlink: true }),
        (error: NodeJS.ErrnoException) => error.code === "ELOOP"
    );
    assert.throws(
        () => resolveExistingPhysicalPath(path.join(base, "missing")),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT"
    );
    assert.throws(
        () => resolveExistingPhysicalDirectory(dangling),
        (error: NodeJS.ErrnoException) => error.code === "ENOENT"
    );
});

test("resolveObservationalPath resolves existing aliases and keeps the spelling of a missing path for labels only", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-observational-path-"));
    const base = realpathSync(root.path);
    const directory = path.join(base, "directory");
    const alias = path.join(base, "alias");
    mkdirSync(directory);
    symlinkSync(directory, alias);
    assert.equal(resolveObservationalPath(alias), directory);

    const missing = path.join(alias, "future");
    const relative = path.relative(process.cwd(), missing);
    assert.equal(resolveObservationalPath(relative), missing);
});

test("uncreated paths resolve physical ancestors and reject dangling, non-directory, or unreadable ancestors", () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-path-ancestor-"));
    const base = realpathSync(root.path);
    const directory = path.join(base, "directory");
    mkdirSync(directory);
    const alias = path.join(base, "alias");
    symlinkSync(directory, alias);
    assert.equal(resolvePathWithExistingAncestor(path.join(alias, "future", "child")), path.join(directory, "future", "child"));

    const dangling = path.join(base, "dangling");
    symlinkSync(path.join(base, "missing"), dangling);
    assert.throws(() => resolvePathWithExistingAncestor(dangling));
    assert.throws(() => resolvePathWithExistingAncestor(path.join(dangling, "child")));

    const file = path.join(base, "file");
    writeFileSync(file, "");
    assert.throws(() => resolvePathWithExistingAncestor(path.join(file, "child")));

    if (process.platform === "win32" || process.getuid?.() === 0) return;

    const locked = path.join(base, "locked");
    mkdirSync(locked, { mode: 0o700 });
    chmodSync(locked, 0o000);
    try {
        assert.throws(
            () => resolvePathWithExistingAncestor(path.join(locked, "future", "child")),
            (error: NodeJS.ErrnoException) => error.code === "EACCES" || error.code === "EPERM"
        );
        assert.throws(
            () => resolveExistingPhysicalDirectory(path.join(locked, "child")),
            (error: NodeJS.ErrnoException) => error.code === "EACCES" || error.code === "EPERM"
        );
    } finally {
        chmodSync(locked, 0o700);
    }
});

test("overlap is symmetric and includes equal paths, not prefix siblings", () => {
    for (const [left, right, expected] of [
        ["/a/b", "/a/b", true],
        ["/a/b", "/a/b/c", true],
        ["/a/b", "/a/b/..c", true],
        ["/a/b", "/a/bc", false],
        ["/a/b", "/a/b/../c", false]
    ] as const) {
        assert.equal(arePathsOverlapping(left, right), expected);
        assert.equal(arePathsOverlapping(right, left), expected);
    }
});
