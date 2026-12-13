import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    loadWorkspaceCatalog,
    readWorkspaceCatalogFile,
    removeWorkspaceCatalogEntry,
    updateWorkspaceCatalogEntry,
    upsertWorkspaceCatalogEntry,
    WorkspaceCatalogConflictError,
    WorkspaceCatalogError,
    WorkspaceCatalogUnknownWorkspaceError,
    WorkspaceCatalogValidationError
} from "../src/config/workspace-catalog.ts";

/**
The temporary roots this file created, removed when the file's tests end.

A fixture that makes a directory owns it: nothing outside this file reads it,
and a test run leaves the temporary directory as it found it.
*/
const createdRoots: string[] = [];

test.after(() => {
    for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

const CATALOG = `{
  "schema": "autodev-workspaces-v1",
  "workspaces": [
    {
      "id": "SimulatorLife/AutoDev",
      "baseBranch": "main",
      "enabled": true,
      "agentRoles": null
    },
    {
      "id": "SimulatorLife/Colourful-Life",
      "baseBranch": "master",
      "enabled": true,
      "agentRoles": null
    }
  ]
}
`;

function fixture(): string {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-workspace-catalog-"));
    createdRoots.push(root);
    mkdirSync(path.join(root, "config"), { recursive: true });
    const catalogPath = path.join(root, "config", "workspaces.json");
    writeFileSync(catalogPath, CATALOG, "utf8");
    return catalogPath;
}

function revisionOf(catalogPath: string): string {
    return createHash("sha256").update(readFileSync(catalogPath)).digest("hex");
}

test("an upsert adds a workspace using the catalog revision it read", () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);
    const workspace = {
        id: "SimulatorLife/New-Workspace",
        baseBranch: "main",
        enabled: false,
        agentRoles: null
    };

    const written = upsertWorkspaceCatalogEntry(catalogPath, workspace, revision);

    assert.equal(written.created, true);
    assert.equal(written.workspace.id, workspace.id);
    assert.equal(written.revision, revisionOf(catalogPath));
    assert.notEqual(written.revision, revision);
    assert.deepEqual(loadWorkspaceCatalog(catalogPath).workspaces.get(workspace.id), workspace);
});

test("an upsert creates a catalog when the caller observed that it was absent", () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-workspace-catalog-create-"));
    createdRoots.push(root);
    const catalogPath = path.join(root, "config", "workspaces.json");
    const workspace = {
        id: "SimulatorLife/New-Workspace",
        baseBranch: "main",
        enabled: true,
        agentRoles: null
    };

    const written = upsertWorkspaceCatalogEntry(catalogPath, workspace, null);

    assert.equal(written.created, true);
    assert.deepEqual(loadWorkspaceCatalog(catalogPath).workspaces.get(workspace.id), workspace);
    assert.equal(written.revision, revisionOf(catalogPath));
    assert.ok(readFileSync(catalogPath, "utf8").endsWith("\n"));
});

test("an upsert with no observed revision never overwrites an existing catalog", () => {
    const catalogPath = fixture();
    const before = readFileSync(catalogPath, "utf8");

    assert.throws(
        () =>
            upsertWorkspaceCatalogEntry(
                catalogPath,
                {
                    id: "SimulatorLife/New-Workspace",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null
                },
                null
            ),
        WorkspaceCatalogConflictError
    );
    assert.equal(readFileSync(catalogPath, "utf8"), before);
});

test("an upsert rejects a stale revision without changing the catalog", () => {
    const catalogPath = fixture();
    const staleRevision = revisionOf(catalogPath);
    writeFileSync(catalogPath, CATALOG.replace('"baseBranch": "master"', '"baseBranch": "trunk"'), "utf8");
    const moved = readFileSync(catalogPath, "utf8");

    assert.throws(
        () =>
            upsertWorkspaceCatalogEntry(
                catalogPath,
                {
                    id: "SimulatorLife/New-Workspace",
                    baseBranch: "main",
                    enabled: true,
                    agentRoles: null
                },
                staleRevision
            ),
        WorkspaceCatalogConflictError
    );
    assert.equal(readFileSync(catalogPath, "utf8"), moved);
});

test("an upsert replaces an existing workspace without creating a duplicate", () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);
    const replacement = {
        id: "SimulatorLife/AutoDev",
        baseBranch: "release",
        enabled: false,
        agentRoles: ["worker"]
    };

    const written = upsertWorkspaceCatalogEntry(catalogPath, replacement, revision);
    const catalog = loadWorkspaceCatalog(catalogPath);

    assert.equal(written.created, false);
    assert.equal(catalog.workspaces.size, 2);
    assert.deepEqual(catalog.workspaces.get(replacement.id), replacement);
    assert.equal(written.revision, revisionOf(catalogPath));
    assert.notEqual(written.revision, revision);
});

test("an upsert rejects an invalid workspace entry without changing the catalog", () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);

    assert.throws(
        () =>
            upsertWorkspaceCatalogEntry(
                catalogPath,
                {
                    id: "SimulatorLife/New-Workspace",
                    baseBranch: ' '.repeat(3),
                    enabled: true,
                    agentRoles: null
                },
                revision
            ),
        WorkspaceCatalogError
    );
    assert.equal(readFileSync(catalogPath, "utf8"), CATALOG);
});

test("a remove deletes a workspace using the catalog revision it read", () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);

    const removed = removeWorkspaceCatalogEntry(catalogPath, "SimulatorLife/AutoDev", revision);

    assert.equal(removed.removed, true);
    assert.equal(removed.revision, revisionOf(catalogPath));
    assert.notEqual(removed.revision, revision);
    assert.equal(loadWorkspaceCatalog(catalogPath).workspaces.has("SimulatorLife/AutoDev"), false);
});

test("a remove rejects a stale revision without changing the catalog", () => {
    const catalogPath = fixture();
    const staleRevision = revisionOf(catalogPath);
    writeFileSync(catalogPath, CATALOG.replace('"baseBranch": "master"', '"baseBranch": "trunk"'), "utf8");
    const moved = readFileSync(catalogPath, "utf8");

    assert.throws(() => removeWorkspaceCatalogEntry(catalogPath, "SimulatorLife/AutoDev", staleRevision), WorkspaceCatalogConflictError);
    assert.equal(readFileSync(catalogPath, "utf8"), moved);
});

test("a missing remove is a no-op at the revision it read", () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);

    const removed = removeWorkspaceCatalogEntry(catalogPath, "SimulatorLife/Missing", revision);

    assert.equal(removed.removed, false);
    assert.equal(removed.revision, revision);
    assert.equal(readFileSync(catalogPath, "utf8"), CATALOG);
});

test("a write changes the catalog and answers with the revision of the file it wrote", () => {
    const catalogPath = fixture();
    const before = readFileSync(catalogPath, "utf8");
    const revision = revisionOf(catalogPath);

    const written = updateWorkspaceCatalogEntry(catalogPath, "SimulatorLife/AutoDev", revision, {
        enabled: false,
        baseBranch: " release ",
        agentRoles: ["worker"]
    });

    assert.equal(written.changed, true);
    assert.equal(written.revision, revisionOf(catalogPath));
    assert.notEqual(written.revision, revision);
    // The write reports the fields whose value actually moved, so the diff says
    // what changed rather than what was asked for.
    assert.deepEqual(written.changedFields, ["enabled", "baseBranch", "agentRoles"]);
    assert.deepEqual(written.workspace, {
        id: "SimulatorLife/AutoDev",
        baseBranch: "release",
        enabled: false,
        agentRoles: ["worker"]
    });

    // The file keeps its shape: the same indentation, the same key order, a
    // trailing newline, and the entry the write did not name.
    const after = readFileSync(catalogPath, "utf8");
    assert.ok(after.endsWith("}\n"));
    assert.ok(after.includes('\n  "schema": "autodev-workspaces-v1",\n'));
    assert.ok(after.includes('\n      "id": "SimulatorLife/AutoDev",\n'));
    assert.ok(after.includes('\n      "baseBranch": "release",\n'));
    assert.ok(after.includes('\n      "enabled": false,\n'));
    assert.ok(after.includes('\n      "agentRoles": [\n        "worker"\n      ]\n'));
    assert.ok(after.includes('\n      "id": "SimulatorLife/Colourful-Life",\n'));
    assert.ok(after.includes('\n      "baseBranch": "master",\n'));
    assert.notEqual(after, before);

    // The catalog the owner wrote is one its own rules accept.
    const catalog = loadWorkspaceCatalog(catalogPath);
    assert.equal(catalog.workspaces.size, 2);
    assert.equal(catalog.workspaces.get("SimulatorLife/AutoDev")?.enabled, false);
});

test("a write that changes nothing but the values it names keeps the rest of the catalog", () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);

    const written = updateWorkspaceCatalogEntry(catalogPath, "SimulatorLife/Colourful-Life", revision, { baseBranch: "master" });

    assert.equal(written.changed, false);
    assert.equal(written.revision, revision);
    assert.equal(readFileSync(catalogPath, "utf8"), CATALOG);
    // A write that set the value the catalog already held changed nothing, so
    // it is not reported as a change.
    assert.deepEqual(written.changedFields, []);
});

test("a write decided on a catalog that has since moved is refused and the file is untouched", () => {
    const catalogPath = fixture();
    const stale = revisionOf(catalogPath);
    writeFileSync(catalogPath, CATALOG.replace('"baseBranch": "master"', '"baseBranch": "trunk"'), "utf8");
    const moved = readFileSync(catalogPath, "utf8");

    assert.throws(
        () =>
            updateWorkspaceCatalogEntry(catalogPath, "SimulatorLife/AutoDev", stale, {
                enabled: false
            }),
        WorkspaceCatalogConflictError
    );
    assert.equal(readFileSync(catalogPath, "utf8"), moved);
});

test("a write that could not be expressed is refused and the file is untouched", () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);

    const refusals: readonly unknown[] = [
        // A revision that is not one.
        { expected: "not-a-revision", update: { enabled: false } },
        // An enablement that is not a flag.
        { expected: revision, update: { enabled: "yes" } },
        // A base branch that is empty.
        { expected: revision, update: { baseBranch: " ".repeat(3) } },
        // A base branch that is not a branch name.
        { expected: revision, update: { baseBranch: 7 } },
        // A role scope that is not a list.
        { expected: revision, update: { agentRoles: "worker" } },
        // A role scope that names no role.
        { expected: revision, update: { agentRoles: [""] } },
        // A role scope that repeats a role.
        { expected: revision, update: { agentRoles: ["worker", " worker "] } },
        // A write that changes nothing.
        { expected: revision, update: {} }
    ];
    for (const refusal of refusals as readonly {
        readonly expected: string;
        readonly update: Record<string, unknown>;
    }[]) {
        assert.throws(
            () => updateWorkspaceCatalogEntry(catalogPath, "SimulatorLife/AutoDev", refusal.expected, refusal.update),
            WorkspaceCatalogValidationError,
            JSON.stringify(refusal.update)
        );
    }
    assert.equal(readFileSync(catalogPath, "utf8"), CATALOG);
});

test("a write to a workspace the catalog does not declare is refused", () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);
    assert.throws(
        () =>
            updateWorkspaceCatalogEntry(catalogPath, "SimulatorLife/Nothing", revision, {
                enabled: false
            }),
        WorkspaceCatalogUnknownWorkspaceError
    );
    assert.equal(readFileSync(catalogPath, "utf8"), CATALOG);
});

test("a write replaces the catalog atomically and leaves no half-written file behind", async () => {
    const catalogPath = fixture();
    const revision = revisionOf(catalogPath);
    const before = statSync(catalogPath);

    const written = updateWorkspaceCatalogEntry(catalogPath, "SimulatorLife/AutoDev", revision, { baseBranch: "release" });

    // The catalog was replaced rather than rewritten in place: the file the
    // operator reads is a new file that was moved into place whole.
    const after = statSync(catalogPath);
    assert.notEqual(after.ino, before.ino);
    assert.equal(after.mode & 0o777, before.mode & 0o777);
    // Nothing but the catalog is left in its directory: a write that failed
    // half way would leave a temporary file there.
    assert.deepEqual(readdirSync(path.dirname(catalogPath)), ["workspaces.json"]);
    assert.equal(written.revision, revisionOf(catalogPath));
});

test("the read publishes the revision of the file it read", async () => {
    const catalogPath = fixture();
    const read = readWorkspaceCatalogFile(catalogPath);
    assert.equal(read.status, "valid");
    assert.equal(read.revision, revisionOf(catalogPath));

    const missing = readWorkspaceCatalogFile(path.join(path.dirname(catalogPath), "nothing.json"));
    assert.equal(missing.status, "unavailable");
    assert.equal(missing.revision, null);
});
