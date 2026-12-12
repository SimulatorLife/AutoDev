import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigRepository, WORKSPACE_CATALOG_SCHEMA } from "@simulatorlife/autodev-data";
import { ZodError } from "zod";

import { dispatchConfigCommand } from "../src/cli/config.ts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const temporaryRoots: string[] = [];

test.after(() => {
    for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-config-import-"));
    temporaryRoots.push(root);
    return root;
}

function withWorkspaceCatalogFile<T>(catalogPath: string, run: () => T): T {
    const previous = process.env.AUTODEV_WORKSPACES_FILE;
    process.env.AUTODEV_WORKSPACES_FILE = catalogPath;
    try {
        return run();
    } finally {
        if (previous === undefined) delete process.env.AUTODEV_WORKSPACES_FILE;
        else process.env.AUTODEV_WORKSPACES_FILE = previous;
    }
}

function writeCatalog(catalogPath: string, workspaces: readonly unknown[]): void {
    mkdirSync(path.dirname(catalogPath), { recursive: true });
    writeFileSync(
        catalogPath,
        `${JSON.stringify({ schema: WORKSPACE_CATALOG_SCHEMA, workspaces }, null, 2)}\n`,
        "utf8"
    );
}

function writeBundle(root: string, bundle: unknown): string {
    const bundlePath = path.join(root, "bundle.json");
    writeFileSync(bundlePath, JSON.stringify(bundle), "utf8");
    return bundlePath;
}

test("config import replaces workspace entries through canonical upserts", () => {
    const root = temporaryRoot();
    const catalogPath = path.join(root, "config", "workspaces.json");
    const bundlePath = writeBundle(root, {
        workspaces: [{ id: "owner/new" }, { id: "local/tools" }]
    });

    const { before, after } = withWorkspaceCatalogFile(catalogPath, () => {
        writeCatalog(catalogPath, [
            {
                id: "stale/entry",
                baseBranch: "old",
                enabled: true,
                agentRoles: null
            }
        ]);
        const before = new ConfigRepository(REPOSITORY_ROOT).readWorkspaceCatalog().revision;
        assert.equal(dispatchConfigCommand("import", ["--file", bundlePath]), 0);
        return { before, after: new ConfigRepository(REPOSITORY_ROOT).readWorkspaceCatalog() };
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
});

test("config import validates workspace entries with the canonical upsert schema", () => {
    const root = temporaryRoot();
    const catalogPath = path.join(root, "config", "workspaces.json");
    const bundlePath = writeBundle(root, {
        workspaces: [{ id: "owner/app", unexpected: true }]
    });

    withWorkspaceCatalogFile(catalogPath, () => {
        writeCatalog(catalogPath, []);
        assert.throws(() => dispatchConfigCommand("import", ["--file", bundlePath]), ZodError);
    });
});
