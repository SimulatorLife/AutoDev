import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    ensureWorkspaceCatalogFile,
    listEnabled,
    loadWorkspaceCatalog,
    readWorkspaceCatalogFile,
    removeWorkspaceCatalogEntry,
    resolveTarget,
    upsertWorkspaceCatalogEntry,
    WORKSPACE_CATALOG_SCHEMA,
    WORKSPACE_ID_PATTERN,
    type WorkspaceCatalogEntry,
    WorkspaceCatalogError
} from "../src/config/workspace-catalog.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const ownerPath = path.join(repositoryRoot, "data", "src", "config", "workspace-catalog.ts");
const canonicalCatalogPath = path.join(repositoryRoot, "config", "workspaces.json");

function runCli(arguments_: string[]): {
    status: number;
    stdout: string;
    stderr: string;
} {
    // Every fixture here drives the CLI through its file argument alone; an
    // ambient AUTODEV_WORKSPACES_JSON (set job-wide by this very validation
    // run) must not silently override it, the way it would for the real
    // `load` command reading this env var directly.
    const { AUTODEV_WORKSPACES_JSON: _autodevWorkspacesJson, ...environment } = process.env;
    const result = spawnSync(process.execPath, [ownerPath, ...arguments_], {
        encoding: "utf8",
        env: environment
    });
    if (result.error) {
        throw result.error;
    }
    if (result.status === null) {
        throw new Error(`CLI terminated with signal ${result.signal ?? "unknown"}`);
    }
    return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr
    };
}

function writeCatalog(name: string, body: unknown): string {
    const directory = mkdtempSync(path.join(tmpdir(), "workspace-catalog-"));
    const file = path.join(directory, `${name}.json`);
    writeFileSync(file, JSON.stringify(body));
    return file;
}

function makeWorkspace(overrides: Partial<WorkspaceCatalogEntry>): WorkspaceCatalogEntry {
    return {
        id: "SimulatorLife/AutoDev",
        baseBranch: "main",
        enabled: true,
        agentRoles: null,
        ...overrides
    };
}

test("the catalog owner exposes the canonical schema and identity regex", () => {
    assert.equal(WORKSPACE_CATALOG_SCHEMA, "autodev-workspaces-v1");
    assert.ok(WORKSPACE_ID_PATTERN instanceof RegExp);
    assert.equal(typeof WorkspaceCatalogError, "function");
});

test("the distribution default workspace catalog ships empty and valid", () => {
    const catalog = loadWorkspaceCatalog(canonicalCatalogPath);
    assert.deepEqual(catalog.list, []);
});

test("the owner validates and indexes multi-owner and local-only registries", () => {
    const file = writeCatalog("multi-owner", {
        schema: "autodev-workspaces-v1",
        workspaces: [
            makeWorkspace({ id: "alice/web-app", baseBranch: "main" }),
            makeWorkspace({ id: "acme-org/web-app", baseBranch: "master" }),
            {
                id: "local/scratch-notes",
                baseBranch: "main",
                enabled: true,
                agentRoles: null,
                kind: "local",
                localPath: path.join(tmpdir(), "notes"),
                visibility: "local"
            }
        ]
    });
    try {
        const catalog = loadWorkspaceCatalog(file);
        assert.ok(catalog.workspaces instanceof Map);
        assert.equal(catalog.workspaces.get("alice/web-app")?.baseBranch, "main");
        assert.equal(catalog.workspaces.get("acme-org/web-app")?.baseBranch, "master");
        assert.equal(catalog.workspaces.get("local/scratch-notes")?.kind, "local");
        assert.deepEqual(listEnabled(catalog), ["alice/web-app", "acme-org/web-app"]);
        const localTarget = resolveTarget(catalog, "local/scratch-notes");
        assert.equal(localTarget.ok, false);
        for (const workspace of catalog.list) {
            assert.equal(workspace.id, workspace.id.match(WORKSPACE_ID_PATTERN)?.[0]);
        }
    } finally {
        rmSync(file, { force: true });
    }
});

test("every canonical workspace names a usable branch", () => {
    const document = JSON.parse(readFileSync(canonicalCatalogPath, "utf8")) as {
        workspaces: Array<{ id: string; baseBranch: string }>;
    };
    for (const workspace of document.workspaces) {
        assert.match(workspace.baseBranch, /^[A-Za-z0-9._/-]+$/u, workspace.id);
    }
});

test("the owner rejects malformed entries, duplicates, and missing files", () => {
    const missing = runCli(["load", path.join(tmpdir(), "missing.json")]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Workspace catalog not found/);

    const wrongSchema = writeCatalog("schema", {
        schema: "other",
        workspaces: []
    });
    const schemaResult = runCli(["load", wrongSchema]);
    assert.equal(schemaResult.status, 1);
    assert.match(schemaResult.stderr, /Workspace catalog is invalid/);
    rmSync(wrongSchema, { force: true });

    const malformed = writeCatalog("malformed", {
        schema: "autodev-workspaces-v1",
        workspaces: [{ id: "noSlash", baseBranch: "main", enabled: true, agentRoles: null }]
    });
    const malformedResult = runCli(["load", malformed]);
    assert.equal(malformedResult.status, 1);
    assert.match(malformedResult.stderr, /invalid identity or enabled flag/);
    rmSync(malformed, { force: true });

    const duplicate = writeCatalog("dup", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "SimulatorLife/AutoDev" }), makeWorkspace({ id: "SimulatorLife/AutoDev" })]
    });
    const duplicateResult = runCli(["load", duplicate]);
    assert.equal(duplicateResult.status, 1);
    assert.match(duplicateResult.stderr, /Duplicate workspace: SimulatorLife\/AutoDev/);
    rmSync(duplicate, { force: true });
});

test("a local path that carries a control character is refused", () => {
    const parseLocalPath = (localPath: string) =>
        loadWorkspaceCatalog("", JSON.stringify({ schema: WORKSPACE_CATALOG_SCHEMA, workspaces: [makeWorkspace({ kind: "local", localPath })] }));
    const root = path.resolve(tmpdir(), "game");
    assert.equal(parseLocalPath(root).workspaces.get("SimulatorLife/AutoDev")?.localPath, root);
    for (const code of [0, 0x09, 0x0a, 0x1f, 0x7f]) {
        assert.throws(() => parseLocalPath(`${root}${String.fromCharCode(code)}game`), /localPath must be a valid absolute path/u);
    }
});

test("the owner requires all four keys, so the canonical file has one shape", () => {
    for (const missing of ["id", "baseBranch", "enabled", "agentRoles"]) {
        const entry: Record<string, unknown> = {
            id: "SimulatorLife/AutoDev",
            baseBranch: "main",
            enabled: true,
            agentRoles: null
        };
        delete entry[missing];
        const file = writeCatalog(`missing-${missing}`, {
            schema: "autodev-workspaces-v1",
            workspaces: [entry]
        });
        const result = runCli(["load", file]);
        assert.equal(result.status, 1, `a catalog without ${missing} is refused`);
        rmSync(file, { force: true });
    }
});

test("the owner normalises every string it reads", () => {
    const file = writeCatalog("padded", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: " SimulatorLife/AutoDev ", baseBranch: " main " })]
    });
    const catalog = loadWorkspaceCatalog(file);
    assert.equal(catalog.list[0]?.id, "SimulatorLife/AutoDev");
    assert.equal(catalog.list[0]?.baseBranch, "main");
    rmSync(file, { force: true });
});

test("resolveTarget enforces id form, presence, enabled, base branch, and role", () => {
    const file = writeCatalog("resolve-target-fixture", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "alice/app", baseBranch: "main" }), makeWorkspace({ id: "acme-org/app", baseBranch: "develop" })]
    });
    try {
        const catalog = loadWorkspaceCatalog(file);
        const known = resolveTarget(catalog, "alice/app");
        assert.equal(known.ok, true);
        if (known.ok) {
            assert.equal(known.workspace.baseBranch, "main");
        }

        const badForm = resolveTarget(catalog, "no-slash");
        assert.equal(badForm.ok, false);
        if (!badForm.ok) assert.match(badForm.reason, /owner\/name form/);

        const unknown = resolveTarget(catalog, "alice/Missing");
        assert.equal(unknown.ok, false);
        if (!unknown.ok) assert.match(unknown.reason, /Unconfigured target repository/);
    } finally {
        rmSync(file, { force: true });
    }

    const restrictedFile = writeCatalog("restricted", {
        schema: "autodev-workspaces-v1",
        workspaces: [
            makeWorkspace({
                id: "SimulatorLife/Locked",
                enabled: true,
                agentRoles: ["codex", "claude"]
            })
        ]
    });
    const restricted = loadWorkspaceCatalog(restrictedFile);
    const unlocked = resolveTarget(restricted, "SimulatorLife/Locked");
    assert.equal(unlocked.ok, true);
    assert.equal(
        resolveTarget(restricted, "SimulatorLife/Locked", {
            agentRole: "codex"
        }).ok,
        true
    );
    const disallowed = resolveTarget(restricted, "SimulatorLife/Locked", {
        agentRole: "gemini"
    });
    assert.equal(disallowed.ok, false);
    if (!disallowed.ok) assert.match(disallowed.reason, /is not allowed for workspace/);
    rmSync(restrictedFile, { force: true });

    const disabledFile = writeCatalog("disabled", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "alice/Off", enabled: false }), makeWorkspace({ id: "acme/legacy", baseBranch: "master" })]
    });
    const disabledCatalog = loadWorkspaceCatalog(disabledFile);
    const disabled = resolveTarget(disabledCatalog, "alice/Off");
    assert.equal(disabled.ok, false);
    if (!disabled.ok) assert.match(disabled.reason, /disabled in the canonical workspace catalog/);

    const baseMatch = resolveTarget(disabledCatalog, "acme/legacy", {
        baseBranch: "master"
    });
    assert.equal(baseMatch.ok, true);
    const baseMismatch = resolveTarget(disabledCatalog, "acme/legacy", {
        baseBranch: "main"
    });
    assert.equal(baseMismatch.ok, false);
    if (!baseMismatch.ok) assert.match(baseMismatch.reason, /base_branch must match/);
    rmSync(disabledFile, { force: true });
});

test("a workspace with no role scope admits every agent", () => {
    // The catalog's own type says that null means the workspace has not
    // declared a role scope, so every agent may work there. The scheduler and
    // the runtime's configuration health already read it that way; the owner
    // has to say the same thing, or the CI refuses every unscoped workspace.
    const file = writeCatalog("role-scope", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "SimulatorLife/Open" }), makeWorkspace({ id: "SimulatorLife/Scoped", agentRoles: ["codex"] })]
    });
    try {
        const catalog = loadWorkspaceCatalog(file);
        assert.equal(resolveTarget(catalog, "SimulatorLife/Open", { agentRole: "codex" }).ok, true);
        assert.equal(resolveTarget(catalog, "SimulatorLife/Scoped", { agentRole: "codex" }).ok, true);
        assert.equal(resolveTarget(catalog, "SimulatorLife/Scoped", { agentRole: "gemini" }).ok, false);
    } finally {
        rmSync(file, { force: true });
    }
});

test("resolve-prompt CLI requires an enabled workspace", () => {
    const file = writeCatalog("prompt-enabled", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "alice/prompts" })]
    });
    try {
        const allowed = runCli(["resolve-prompt", file, "alice/prompts"]);
        assert.equal(allowed.status, 0);
        assert.equal((JSON.parse(allowed.stdout) as WorkspaceCatalogEntry).id, "alice/prompts");
        const missing = runCli(["resolve-prompt", file, "alice/Ghost"]);
        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /not present in the canonical workspace catalog/);
    } finally {
        rmSync(file, { force: true });
    }

    const disabledFile = writeCatalog("prompt-disabled", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "SimulatorLife/Auto", enabled: false })]
    });
    try {
        const disabled = runCli(["resolve-prompt", disabledFile, "SimulatorLife/Auto"]);
        assert.equal(disabled.status, 1);
        assert.match(disabled.stderr, /not enabled in the canonical workspace catalog/);
    } finally {
        rmSync(disabledFile, { force: true });
    }
});

test("listEnabled returns only the enabled workspace ids", () => {
    const file = writeCatalog("mixed", {
        schema: "autodev-workspaces-v1",
        workspaces: [
            makeWorkspace({ id: "SimulatorLife/A", enabled: true }),
            makeWorkspace({ id: "SimulatorLife/B", enabled: false }),
            makeWorkspace({ id: "SimulatorLife/C", enabled: true })
        ]
    });
    const catalog = loadWorkspaceCatalog(file);
    assert.deepEqual(listEnabled(catalog), ["SimulatorLife/A", "SimulatorLife/C"]);
    rmSync(file, { force: true });
});

test("the tolerant reader distinguishes missing, broken, and valid catalogs", () => {
    const missing = readWorkspaceCatalogFile(path.join(tmpdir(), "autodev-missing-catalog.json"));
    assert.equal(missing.status, "unavailable");
    assert.deepEqual(missing.workspaces, []);

    const brokenFile = writeCatalog("broken", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "no-slash" })]
    });
    const broken = readWorkspaceCatalogFile(brokenFile);
    assert.equal(broken.status, "invalid");
    assert.deepEqual(broken.workspaces, []);
    assert.match(broken.reason ?? "", /invalid identity or enabled flag/);
    rmSync(brokenFile, { force: true });

    const valid = readWorkspaceCatalogFile(canonicalCatalogPath);
    assert.equal(valid.status, "valid");
    assert.deepEqual(valid.workspaces, []);
});

test("loadWorkspaceCatalog validates an inline environment catalog document", () => {
    const catalog = loadWorkspaceCatalog(
        "",
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [makeWorkspace({ id: "SimulatorLife/AutoDev" })]
        })
    );
    assert.equal(catalog.list.length, 1);
    assert.throws(() => loadWorkspaceCatalog("", JSON.stringify({ schema: "other", workspaces: [] })), WorkspaceCatalogError);
});

test("the CLI surfaces success JSON and fail-closed exit codes", () => {
    const cliFixture = writeCatalog("cli-ok", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "alice/web-app" }), makeWorkspace({ id: "acme-org/api-service" })]
    });
    try {
        const ok = runCli(["resolve-target", cliFixture, "alice/web-app"]);
        assert.equal(ok.status, 0);
        const parsed = JSON.parse(ok.stdout) as WorkspaceCatalogEntry;
        assert.equal(parsed.id, "alice/web-app");
        assert.equal(parsed.enabled, true);

        const unknown = runCli(["resolve-target", cliFixture, "alice/Ghost"]);
        assert.equal(unknown.status, 1);
        assert.match(unknown.stderr, /Unconfigured target repository/);

        const prompt = runCli(["resolve-prompt", cliFixture, "acme-org/api-service"]);
        assert.equal(prompt.status, 0);
        assert.equal(JSON.parse(prompt.stdout).id, "acme-org/api-service");

        const list = runCli(["list-enabled", cliFixture]);
        assert.equal(list.status, 0);
        const ids = JSON.parse(list.stdout) as string[];
        assert.deepEqual(ids, ["alice/web-app", "acme-org/api-service"]);
    } finally {
        rmSync(cliFixture, { force: true });
    }

    const disabledFile = writeCatalog("cli-disabled", {
        schema: "autodev-workspaces-v1",
        workspaces: [makeWorkspace({ id: "alice/Off", enabled: false })]
    });
    const disabled = runCli(["resolve-target", disabledFile, "alice/Off"]);
    assert.equal(disabled.status, 1);
    assert.match(disabled.stderr, /disabled in the canonical workspace catalog/);
    rmSync(disabledFile, { force: true });

    const unknownCommand = runCli(["nope", canonicalCatalogPath]);
    assert.equal(unknownCommand.status, 1);
});

test("ensureWorkspaceCatalogFile, upsertWorkspaceCatalogEntry, and removeWorkspaceCatalogEntry manage consumer catalogs atomically", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "workspace-crud-"));
    try {
        const file = path.join(directory, "workspaces.json");
        const created = ensureWorkspaceCatalogFile(file);
        assert.equal(created.created, true);
        assert.deepEqual(readWorkspaceCatalogFile(file).workspaces, []);

        let revision = created.revision;
        revision = upsertWorkspaceCatalogEntry(file, makeWorkspace({ id: "alice/app" }), revision).revision;
        revision = upsertWorkspaceCatalogEntry(
            file,
            makeWorkspace({ id: "acme/app", kind: "local", visibility: "local", commandProfile: "none" }),
            revision
        ).revision;
        assert.deepEqual(
            readWorkspaceCatalogFile(file).workspaces.map((w) => w.id),
            ["alice/app", "acme/app"]
        );

        const removed = removeWorkspaceCatalogEntry(file, "alice/app", revision);
        assert.equal(removed.removed, true);
        assert.deepEqual(
            readWorkspaceCatalogFile(file).workspaces.map((w) => w.id),
            ["acme/app"]
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
