import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigRepository, WORKSPACE_CATALOG_SCHEMA } from "@simulatorlife/autodev-data";

import { getOperationHistory } from "../src/control-api/operation-audit.ts";
import { createConfigCli } from "../src/operations/host/setup.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const AUDITED_MUTATION_COLLATOR = new Intl.Collator();
const temporaryRoots: string[] = [];

test.after(() => {
    for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

async function serveConfig(argv: string[]): Promise<number> {
    let exitCode = 0;
    await createConfigCli().serve(argv, {
        stdout: () => {},
        exit: (code) => {
            exitCode = code;
        }
    });
    return exitCode;
}

function temporaryRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-config-import-"));
    temporaryRoots.push(root);
    return root;
}

async function withWorkspaceCatalogFile<T>(catalogPath: string, run: () => Promise<T>): Promise<T> {
    const previous = process.env.AUTODEV_WORKSPACES_FILE;
    process.env.AUTODEV_WORKSPACES_FILE = catalogPath;
    try {
        return await run();
    } finally {
        if (previous === undefined) delete process.env.AUTODEV_WORKSPACES_FILE;
        else process.env.AUTODEV_WORKSPACES_FILE = previous;
    }
}

function writeCatalog(catalogPath: string, workspaces: readonly unknown[]): void {
    mkdirSync(path.dirname(catalogPath), { recursive: true });
    writeFileSync(catalogPath, `${JSON.stringify({ schema: WORKSPACE_CATALOG_SCHEMA, workspaces }, null, 2)}\n`, "utf8");
}

function writeBundle(root: string, bundle: unknown): string {
    const bundlePath = path.join(root, "bundle.json");
    writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
    return bundlePath;
}

test("config import replaces workspace entries through canonical operations", async () => {
    const root = temporaryRoot();
    const catalogPath = path.join(root, "config", "workspaces.json");
    const bundlePath = writeBundle(root, {
        workspaces: [{ id: "owner/new" }, { id: "local/tools" }]
    });

    const { before, after } = await withWorkspaceCatalogFile(catalogPath, async () => {
        writeCatalog(catalogPath, [
            {
                id: "stale/entry",
                baseBranch: "old",
                enabled: true,
                agentRoles: null
            }
        ]);
        const revisionBefore = new ConfigRepository(REPOSITORY_ROOT).readWorkspaceCatalog().revision;
        assert.equal(await serveConfig(["import", "--file", bundlePath]), 0);
        return { before: revisionBefore, after: new ConfigRepository(REPOSITORY_ROOT).readWorkspaceCatalog() };
    });

    assert.equal(after.status, "valid");
    assert.notEqual(after.revision, before);
    assert.deepEqual(after.workspaces, [
        {
            id: "owner/new",
            baseBranch: "main",
            enabled: true,
            agentRoles: null,
            kind: "github"
        },
        {
            id: "local/tools",
            baseBranch: "main",
            enabled: true,
            agentRoles: null,
            kind: "local",
            visibility: "local"
        }
    ]);
    const auditedMutations = getOperationHistory("/control/workspaces/")
        .slice(0, 3)
        .map((entry) => `${String(entry.action)}:${String(entry.actor)}`)
        .sort(AUDITED_MUTATION_COLLATOR.compare);
    assert.deepEqual(auditedMutations, [
        "remove_workspace_catalog_entry:cli",
        "upsert_workspace_catalog_entry:cli",
        "upsert_workspace_catalog_entry:cli"
    ]);
});

test("config import validates all workspace entries before changing the catalog", async () => {
    const root = temporaryRoot();
    const catalogPath = path.join(root, "config", "workspaces.json");
    const bundlePath = writeBundle(root, {
        workspaces: [{ id: "owner/app", unexpected: true }]
    });

    await withWorkspaceCatalogFile(catalogPath, async () => {
        writeCatalog(catalogPath, [
            {
                id: "owner/existing",
                baseBranch: "main",
                enabled: true,
                agentRoles: null
            }
        ]);
        const before = new ConfigRepository(REPOSITORY_ROOT).readWorkspaceCatalog();
        assert.notEqual(await serveConfig(["import", "--file", bundlePath]), 0);
        const after = new ConfigRepository(REPOSITORY_ROOT).readWorkspaceCatalog();
        assert.equal(after.revision, before.revision);
        assert.deepEqual(after.workspaces, before.workspaces);
    });
});
