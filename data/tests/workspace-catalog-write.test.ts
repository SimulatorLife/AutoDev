import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    truncateSync,
    unlinkSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { compareStrings } from "@simulatorlife/autodev-core";

import {
    ensureWorkspaceCatalogFile,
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
                    baseBranch: " ".repeat(3),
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
    // No temporary write is left behind. Windows uses the existing stable
    // directory-lease sidecar; it must never be deleted between writers.
    assert.deepEqual(
        readdirSync(path.dirname(catalogPath)).sort(compareStrings),
        process.platform === "win32" ? [".autodev-directory.lock", "workspaces.json"] : ["workspaces.json"]
    );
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

const PROCESS_FIXTURE = fileURLToPath(new URL("support/workspace-catalog-process.ts", import.meta.url));

interface ProcessWriteResult {
    readonly ok: boolean;
    readonly conflict?: boolean;
    readonly result?: { readonly created: boolean; readonly revision: string };
}

interface CatalogProcess {
    readonly child: ChildProcess;
    readonly exited: Promise<unknown>;
    write(): Promise<ProcessWriteResult>;
}

async function writerProcess(
    t: TestContext,
    action: "hold" | "upsert" | "ensure" | "update" | "remove",
    catalog: string,
    id = "",
    revision = ""
): Promise<CatalogProcess> {
    const child = fork(PROCESS_FIXTURE, [action, catalog, id, revision], { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const exited = once(child, "exit");
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
    });
    const exitBefore = async (stage: string): Promise<never> => {
        await exited;
        throw new Error(`Catalog process exited before ${stage}.`);
    };
    const [ready] = await Promise.race([once(child, "message"), exitBefore("readiness")]);
    assert.deepEqual(ready, { ready: true });
    return {
        child,
        exited,
        async write() {
            const response = Promise.race([once(child, "message"), exitBefore("write receipt")]);
            child.send("write");
            const [result] = await response;
            await exited;
            return result as ProcessWriteResult;
        }
    };
}

test("actual concurrent writers cannot both replace the same expected catalog revision", { timeout: 15_000 }, async (t) => {
    const catalog = fixture();
    const expected = revisionOf(catalog);
    const left = await writerProcess(t, "upsert", catalog, "local/left", expected);
    const right = await writerProcess(t, "upsert", catalog, "local/right", expected);
    const [a, b] = await Promise.all([left.write(), right.write()]);
    assert.equal(Number(a.ok) + Number(b.ok), 1);
    assert.equal((a.ok ? b : a).conflict, true);
    assert.equal((a.ok ? a : b).result?.revision, revisionOf(catalog));
    // A deliberate retry from newly read bytes preserves the winning write;
    // the original caller revision is never silently replayed.
    const absent = a.ok ? "local/right" : "local/left";
    const retry = await writerProcess(t, "upsert", catalog, absent, revisionOf(catalog));
    assert.equal((await retry.write()).ok, true);
    const ids = loadWorkspaceCatalog(catalog).workspaces;
    assert.ok(ids.has("local/left"));
    assert.ok(ids.has("local/right"));
    assert.equal(ids.size, 4);
});

test("all catalog writers respect an actual foreign directory lease and recover after its owner dies", { timeout: 15_000 }, async (t) => {
    const catalog = fixture();
    const before = readFileSync(catalog);
    const revision = revisionOf(catalog);
    const missing = path.join(path.dirname(catalog), "new-catalog.json");
    const held = await writerProcess(t, "hold", catalog);
    const alias = path.join(path.dirname(path.dirname(catalog)), "alias");
    symlinkSync(path.dirname(catalog), alias, "junction");
    for (const [action, file, id, expected] of [
        ["upsert", catalog, "local/blocked", revision],
        ["update", catalog, "SimulatorLife/AutoDev", revision],
        ["update", path.join(alias, "workspaces.json"), "SimulatorLife/AutoDev", revision],
        ["remove", catalog, "SimulatorLife/AutoDev", revision],
        ["ensure", missing, "", ""],
        ["upsert", missing, "local/new", "missing"]
    ] as const) {
        const writer = await writerProcess(t, action, file, id, expected);
        assert.deepEqual(await writer.write(), { ok: false, conflict: true });
        assert.deepEqual(readFileSync(catalog), before);
        assert.equal(existsSync(missing), false);
    }
    // Terminate only the known subprocess owning the fixture lease. Kernel
    // release, not stale lock age/PID guessing, permits the next transaction.
    assert.equal(held.child.kill("SIGKILL"), true);
    await held.exited;
    const created = ensureWorkspaceCatalogFile(missing);
    assert.equal(created.created, true);
    assert.ok(updateWorkspaceCatalogEntry(catalog, "SimulatorLife/AutoDev", revision, { enabled: false }).changed);
});

test("concurrent missing-catalog initialization creates a single complete document", { timeout: 15_000 }, async (t) => {
    const catalog = fixture();
    const missing = path.join(path.dirname(catalog), "new-catalog.json");
    const left = await writerProcess(t, "ensure", missing);
    const right = await writerProcess(t, "ensure", missing);
    const [a, b] = await Promise.all([left.write(), right.write()]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(Number(a.result?.created) + Number(b.result?.created), 1);
    assert.equal(a.result?.revision, b.result?.revision);
    assert.equal(a.result?.revision, revisionOf(missing));
    assert.equal(loadWorkspaceCatalog(missing).workspaces.size, 0);
});

test("an ambiguous extra catalog link refuses writes without deleting the linked file", () => {
    const catalog = fixture();
    const extra = path.join(path.dirname(catalog), "uncertain-staging-link");
    const before = readFileSync(catalog);
    const revision = revisionOf(catalog);
    linkSync(catalog, extra);
    assert.throws(() => updateWorkspaceCatalogEntry(catalog, "SimulatorLife/AutoDev", revision, { enabled: false }), /multiple hard links/u);
    assert.deepEqual(readFileSync(catalog), before);
    assert.deepEqual(readFileSync(extra), before);
    // Only the test removes its own known extra link. The writer never
    // guesses which other name an interrupted initializer may have left.
    unlinkSync(extra);
    assert.ok(updateWorkspaceCatalogEntry(catalog, "SimulatorLife/AutoDev", revision, { enabled: false }).changed);
});

test("a symlink at the catalog filename cannot redirect a conditional write", () => {
    const catalog = fixture();
    const before = readFileSync(catalog);
    const revision = revisionOf(catalog);
    const alias = path.join(path.dirname(catalog), "redirected.json");
    symlinkSync(catalog, alias, "file");
    assert.throws(() => updateWorkspaceCatalogEntry(alias, "SimulatorLife/AutoDev", revision, { enabled: false }), /symbolic link/u);
    assert.deepEqual(readFileSync(catalog), before);
    assert.deepEqual(readFileSync(alias), before);
});

test("an oversized existing catalog is refused before a writer allocates or replaces it", () => {
    const catalog = fixture();
    const size = 16 * 1024 * 1024 + 1;
    truncateSync(catalog, size);
    assert.throws(() => updateWorkspaceCatalogEntry(catalog, "SimulatorLife/AutoDev", "a".repeat(64), { enabled: false }), /16 MiB write capacity/u);
    assert.equal(statSync(catalog).size, size);
});

test("a delivery is written once, read back, and refused where there is no GitHub repository", () => {
    const catalogPath = fixture();
    const id = "SimulatorLife/AutoDev";
    const unchanged = updateWorkspaceCatalogEntry(catalogPath, id, revisionOf(catalogPath), { delivery: "local" });
    assert.deepEqual(unchanged.changedFields, [], "an entry that says nothing already delivers locally");
    assert.equal(readFileSync(catalogPath, "utf8"), CATALOG);

    const written = updateWorkspaceCatalogEntry(catalogPath, id, revisionOf(catalogPath), { delivery: "github-pr" });
    assert.deepEqual(written.changedFields, ["delivery"]);
    assert.equal(loadWorkspaceCatalog(catalogPath).workspaces.get(id)?.delivery, "github-pr");

    const local = { id: "local/notes", baseBranch: "main", enabled: true, agentRoles: null, kind: "local" as const };
    const revision = upsertWorkspaceCatalogEntry(catalogPath, local, revisionOf(catalogPath)).revision;
    assert.throws(() => updateWorkspaceCatalogEntry(catalogPath, local.id, revision, { delivery: "github-pr" }), WorkspaceCatalogValidationError);
    assert.equal(revisionOf(catalogPath), revision);
});

test("a catalog that declares an unusable delivery is refused", () => {
    const entry = { id: "SimulatorLife/AutoDev", baseBranch: "main", enabled: true, agentRoles: null };
    const catalog = (fields: Record<string, unknown>) => JSON.stringify({ schema: "autodev-workspaces-v1", workspaces: [{ ...entry, ...fields }] });
    assert.throws(() => loadWorkspaceCatalog("unused", catalog({ delivery: "email" })), /invalid delivery/u);
    assert.throws(() => loadWorkspaceCatalog("unused", catalog({ delivery: "github-pr", kind: "local" })), /not a GitHub repository/u);
});
