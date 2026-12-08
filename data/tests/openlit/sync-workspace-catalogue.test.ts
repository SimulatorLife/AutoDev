import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigRepository } from "../../src/config/config-repository.ts";
import { buildPrismaSyncScript, loadWorkspaceCatalogue, syncWorkspaceCatalogue } from "../../src/openlit/sync-workspace-catalogue.ts";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

const expectedWorkspaceIds = ["alice/web-app", "acme-org/service"];

test("Data's default workspace catalog ships clean with consumer overrides isolated", async () => {
    const defaultCatalog = new ConfigRepository(repositoryRoot).readWorkspaceCatalog();
    assert.equal(defaultCatalog.status, "valid");
    assert.deepEqual(defaultCatalog.workspaces, []);

    const isolatedRoot = await mkdtemp(join(tmpdir(), "autodev-openlit-catalog-"));
    try {
        await mkdir(join(isolatedRoot, "config"), { recursive: true });
        await writeFile(
            join(isolatedRoot, "config", "workspaces.json"),
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    { id: "alice/web-app", baseBranch: "main", enabled: true, agentRoles: null },
                    { id: "acme-org/service", baseBranch: "master", enabled: true, agentRoles: null }
                ]
            }),
            "utf8"
        );
        const catalog = new ConfigRepository(isolatedRoot).readWorkspaceCatalog();
        assert.equal(catalog.status, "valid");
        assert.deepEqual(
            catalog.workspaces.map((workspace) => workspace.id),
            expectedWorkspaceIds
        );
        assert.equal(catalog.workspaces.find((workspace) => workspace.id === "acme-org/service")?.baseBranch, "master");
        assert.ok(catalog.workspaces.every((workspace) => workspace.enabled));
        assert.ok(catalog.workspaces.every((workspace) => workspace.agentRoles === null));
    } finally {
        await rm(isolatedRoot, { recursive: true, force: true });
    }
});

test("OpenLIT workspace sync defaults to generic AutoDev org and accepts configurable organisation labels", () => {
    const defaultScript = buildPrismaSyncScript(expectedWorkspaceIds);
    assert.match(defaultScript, /const ORGANISATION_NAME = "AutoDev"/u);
    assert.match(defaultScript, /const ORGANISATION_SLUG = "autodev"/u);
    assert.doesNotMatch(defaultScript, /SimulatorLife/u);

    const customScript = buildPrismaSyncScript(expectedWorkspaceIds, { name: "Acme Engineering", slug: "acme-engineering" });
    assert.match(customScript, /const ORGANISATION_NAME = "Acme Engineering"/u);
    assert.match(customScript, /const ORGANISATION_SLUG = "acme-engineering"/u);

    const linkStart = defaultScript.indexOf("await prisma.databaseConfigUser.create(");
    assert.notEqual(linkStart, -1);
    const linkEnd = defaultScript.indexOf("\n      });", linkStart);
    assert.notEqual(linkEnd, -1);
    const databaseConfigUserCreate = defaultScript.slice(linkStart, linkEnd);
    assert.match(databaseConfigUserCreate, /isCurrent: true/u);
    assert.doesNotMatch(databaseConfigUserCreate, /can(?:Edit|Share|Delete):/u);
});

test("OpenLIT workspace projection consumes Data's canonical workspace ids", async () => {
    const isolatedRoot = await mkdtemp(join(tmpdir(), "autodev-openlit-proj-"));
    try {
        await mkdir(join(isolatedRoot, "config"), { recursive: true });
        await writeFile(
            join(isolatedRoot, "config", "workspaces.json"),
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [
                    { id: "alice/web-app", baseBranch: "main", enabled: true, agentRoles: null },
                    { id: "acme-org/service", baseBranch: "main", enabled: true, agentRoles: null }
                ]
            }),
            "utf8"
        );
        const workspaces = loadWorkspaceCatalogue(isolatedRoot);
        assert.deepEqual(
            workspaces.map((workspace) => workspace.id),
            expectedWorkspaceIds
        );
    } finally {
        await rm(isolatedRoot, { recursive: true, force: true });
    }
});

test("OpenLIT workspace projection fails closed for an invalid canonical registry", async () => {
    const isolatedRoot = await mkdtemp(join(tmpdir(), "autodev-workspace-source-"));
    try {
        const configDirectory = join(isolatedRoot, "config");
        await mkdir(configDirectory, { recursive: true });
        await writeFile(
            join(configDirectory, "workspaces.json"),
            JSON.stringify({
                schema: "autodev-workspaces-v1",
                workspaces: [{ id: "alice/Missing", enabled: true }]
            }),
            "utf8"
        );
        assert.throws(() => loadWorkspaceCatalogue(isolatedRoot), /Workspace catalog is invalid/u);
    } finally {
        await rm(isolatedRoot, { recursive: true, force: true });
    }
});

test("syncWorkspaceCatalogue uses configurable organisation when synchronizing empty/registered catalog", async () => {
    try {
        const result1 = await syncWorkspaceCatalogue({ repositoryRoot });
        assert.equal(result1.organisation, "AutoDev");
        assert.equal(result1.project, "AutoDev");
        assert.equal(result1.environment, "production");
        assert.equal(result1.collapsedProjects.length, 0);
    } catch (error) {
        const message = (error as Error).message;
        if (message.includes("Cannot connect to the Docker daemon") || message.includes("No such container") || message.includes("ENOENT")) {
            return;
        }
        throw error;
    }
});
