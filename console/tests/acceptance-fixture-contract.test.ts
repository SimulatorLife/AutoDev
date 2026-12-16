import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    dispatchPlaytestingAnalysis,
    fetchGithubWorkflows,
    fetchMcps,
    fetchPlaytestingAnalystRuns,
    fetchWorkspacePlaytestApproval,
    fetchWorkspaces,
    patchMcpServer,
    updateWorkspaceCatalogEntry
} from "../src/lib/server/control-api.ts";

const WORKSPACE_ID = "fixture/game";

test("the browser acceptance fixture serves the actual Console operation client", { timeout: 30_000 }, async (t) => {
    const child = fork(fileURLToPath(new URL("../e2e/playtesting-control-api-fixture.ts", import.meta.url)), [], {
        env: {
            ...process.env,
            AUTODEV_PLAYTEST_FIXTURE_PORT: "0",
            AUTODEV_OPENLIT_USAGE_URL: "http://127.0.0.1:1",
            AUTODEV_OPENLIT_USAGE_TOKEN: "acceptance-contract-fixture-token"
        },
        execArgv: [],
        stdio: ["ignore", "ignore", "inherit", "ipc"]
    });
    const exited = once(child, "exit");
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        await exited;
    });
    const prematureExit = async (): Promise<never> => {
        const [code, signal] = await exited;
        throw new Error(`Acceptance fixture exited before listening: ${code ?? signal}`);
    };
    const [ready] = await Promise.race([once(child, "message"), prematureExit()]);
    assert.ok(typeof ready.port === "number" && ready.port > 0);
    const config = { baseUrl: `http://127.0.0.1:${ready.port}`, serviceToken: "acceptance-contract-fixture-token" };

    const workspaces = await fetchWorkspaces(config);
    assert.equal(workspaces.kind, "ok", JSON.stringify(workspaces));
    const revision = workspaces.data.revision;
    assert.ok(revision);
    const updated = await updateWorkspaceCatalogEntry({ workspaceId: WORKSPACE_ID, expectedRevision: revision, enabled: false }, config);
    assert.equal(updated.kind, "ok", JSON.stringify(updated));
    assert.equal(updated.data.workspace.enabled, false);
    assert.notEqual(updated.data.revision, revision);
    const stale = await updateWorkspaceCatalogEntry({ workspaceId: WORKSPACE_ID, expectedRevision: revision, enabled: true }, config);
    assert.equal(stale.kind, "http-error");
    assert.equal(stale.code, "autodev_control_workspace_revision_conflict");
    const current = await fetchWorkspaces(config);
    assert.equal(current.kind, "ok");
    assert.equal(current.data.workspaces.find((workspace) => workspace.id === WORKSPACE_ID)?.enabled, false);

    const mcps = await fetchMcps(config);
    assert.equal(mcps.kind, "ok", JSON.stringify(mcps));
    assert.ok(mcps.data.revision);
    const name = "openaiDeveloperDocs";
    const changedUrl = "https://docs.example.test/updated";
    const changed = await patchMcpServer(name, { expectedRevision: mcps.data.revision, launch: { url: changedUrl } }, config);
    assert.equal(changed.kind, "ok", JSON.stringify(changed));
    assert.equal(changed.data.launch.url, changedUrl);
    const staleMcp = await patchMcpServer(name, { expectedRevision: mcps.data.revision, launch: { url: "https://docs.example.test/stale" } }, config);
    assert.equal(staleMcp.kind, "http-error");
    assert.equal(staleMcp.code, "autodev_control_mcp_revision_conflict");

    const toggle = await fetch(`${config.baseUrl}/fixture/github/state?state=unavailable`, { method: "POST" });
    assert.equal(toggle.status, 200);
    const github = await fetchGithubWorkflows(config);
    assert.equal(github.kind, "ok", JSON.stringify(github));
    assert.equal(github.data.runtimeFactsAvailable, false);

    const approval = await fetchWorkspacePlaytestApproval(WORKSPACE_ID, config);
    assert.equal(approval.kind, "ok", JSON.stringify(approval));
    assert.equal(approval.data.approval, null);

    const analysis = await dispatchPlaytestingAnalysis({ workspaceId: WORKSPACE_ID, episodeIds: ["episode-17"] }, config);
    assert.equal(analysis.kind, "ok", JSON.stringify(analysis));
    assert.equal(analysis.data.requested, 1);
    const runs = await fetchPlaytestingAnalystRuns(WORKSPACE_ID, config);
    assert.equal(runs.kind, "ok", JSON.stringify(runs));
    assert.equal(runs.data.runs.length, 1);
});
