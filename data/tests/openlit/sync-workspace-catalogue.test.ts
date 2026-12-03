import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigRepository } from "../../src/config/config-repository.ts";
import { buildPrismaSyncScript, loadWorkspaceCatalogue, syncWorkspaceCatalogue } from "../../src/openlit/sync-workspace-catalogue.ts";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

const expectedWorkspaceIds = [
    "SimulatorLife/3DSpider",
    "SimulatorLife/AutoDev",
    "SimulatorLife/Colourful-Life",
    "SimulatorLife/GMLoop",
    "SimulatorLife/RacingGame"
];

test("Data's workspace catalog is the single workspace identity and branch source", () => {
    const catalog = new ConfigRepository(repositoryRoot).readWorkspaceCatalog();
    assert.equal(catalog.status, "valid");
    assert.deepEqual(
        catalog.workspaces.map((workspace) => workspace.id),
        expectedWorkspaceIds
    );
    assert.equal(catalog.workspaces.find((workspace) => workspace.id === "SimulatorLife/Colourful-Life")?.baseBranch, "master");
    assert.ok(catalog.workspaces.every((workspace) => workspace.enabled));
    assert.ok(catalog.workspaces.every((workspace) => workspace.agentRoles === null));
});

test("OpenLIT workspace sync writes only the current DatabaseConfigUser schema", () => {
    const script = buildPrismaSyncScript(expectedWorkspaceIds);
    const linkStart = script.indexOf("await prisma.databaseConfigUser.create(");
    assert.notEqual(linkStart, -1);
    const linkEnd = script.indexOf("\n      });", linkStart);
    assert.notEqual(linkEnd, -1);
    const databaseConfigUserCreate = script.slice(linkStart, linkEnd);
    assert.match(databaseConfigUserCreate, /isCurrent: true/u);
    assert.doesNotMatch(databaseConfigUserCreate, /can(?:Edit|Share|Delete):/u);
});

test("OpenLIT workspace projection consumes Data's canonical workspace ids", () => {
    const workspaces = loadWorkspaceCatalogue(repositoryRoot);
    assert.deepEqual(
        workspaces.map((workspace) => workspace.id),
        expectedWorkspaceIds
    );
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
                workspaces: [{ id: "SimulatorLife/Missing", enabled: true }]
            }),
            "utf8"
        );
        assert.throws(() => loadWorkspaceCatalogue(isolatedRoot), /Workspace catalog is invalid/u);
    } finally {
        await rm(isolatedRoot, { recursive: true, force: true });
    }
});

test("syncWorkspaceCatalogue synchronizes canonical AutoDev project and collapses silos idempotently", async () => {
    try {
        const result1 = await syncWorkspaceCatalogue({ repositoryRoot });
        assert.equal(result1.organisation, "SimulatorLife");
        assert.equal(result1.project, "AutoDev");
        assert.equal(result1.environment, "production");
        assert.equal(result1.totalWorkspaces, expectedWorkspaceIds.length);
        assert.ok(result1.workspaces.includes("SimulatorLife/AutoDev"));
        assert.ok(result1.workspaces.includes("SimulatorLife/RacingGame"));

        const result2 = await syncWorkspaceCatalogue({ repositoryRoot });
        assert.equal(result2.organisation, "SimulatorLife");
        assert.equal(result2.project, "AutoDev");
        assert.equal(result2.environment, "production");
        assert.equal(result2.collapsedProjects.length, 0, "Second run should have 0 projects to collapse");
        assert.equal(result2.totalWorkspaces, expectedWorkspaceIds.length);
    } catch (error) {
        const message = (error as Error).message;
        if (message.includes("Cannot connect to the Docker daemon") || message.includes("No such container") || message.includes("ENOENT")) {
            return;
        }
        throw error;
    }
});
