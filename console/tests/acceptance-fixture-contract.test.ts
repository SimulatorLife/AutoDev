import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { OpenLITUsageClient } from "@simulatorlife/autodev-data/usage";

import { readActiveRuns } from "../src/features/playtesting/active-runs/state.ts";
import {
    isPlaytestingComparisonDecision,
    isPlaytestingRunRequestLookup,
    isPlaytestingRunStarted
} from "../src/features/playtesting/playtesting-client-guards.ts";
import {
    cancelPlaytestingRun,
    decidePlaytestingComparison,
    dispatchPlaytestingAnalysis,
    fetchGithubWorkflows,
    fetchMcps,
    fetchPlaytestingActiveRuns,
    fetchPlaytestingAnalystRuns,
    fetchWorkspacePlaytestApproval,
    fetchWorkspaces,
    lookupPlaytestingRequest,
    patchMcpServer,
    postWorkspacePlaytestApproval,
    startPlaytestingRun,
    updateWorkspaceCatalogEntry,
    waitForPlaytestingRun
} from "../src/lib/server/control-api.ts";

const WORKSPACE_ID = "fixture/game";

async function startAcceptanceFixture(t: TestContext, fixture: string, environment: Readonly<Record<string, string>>): Promise<string> {
    const child = fork(fileURLToPath(new URL("../e2e/" + fixture, import.meta.url)), [], {
        env: { ...process.env, ...environment },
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
    return `http://127.0.0.1:${ready.port}`;
}

test("the browser acceptance fixture serves the actual Console operation client", { timeout: 30_000 }, async (t) => {
    const baseUrl = await startAcceptanceFixture(t, "playtesting-control-api-fixture.ts", {
        AUTODEV_PLAYTEST_FIXTURE_PORT: "0",
        AUTODEV_OPENLIT_USAGE_URL: "http://127.0.0.1:1",
        AUTODEV_OPENLIT_USAGE_TOKEN: "acceptance-contract-fixture-token"
    });
    const config = { baseUrl, serviceToken: "acceptance-contract-fixture-token" };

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

    const approved = await postWorkspacePlaytestApproval(
        WORKSPACE_ID,
        {
            expectedRevision: null,
            checkoutRoot: "/tmp/synthetic-game",
            adapterImageDigest: "sha256:" + "a".repeat(64),
            workingDirectory: "server",
            adapterCommand: ["node", "adapter.mjs"],
            allowedScenarios: ["tutorial"],
            allowedPolicies: ["random"],
            limits: {
                cpuCores: 1,
                memoryBytes: 134_217_728,
                processCount: 2,
                wallTimeMs: 60_000,
                artifactBytes: 1_048_576,
                workerCount: 1,
                episodeCount: 10,
                maxStepsPerEpisode: 20,
                critiqueCount: 0
            },
            retentionDays: 30,
            issueReporting: "disabled",
            humanStudyAllowed: false
        },
        config
    );
    assert.equal(approved.kind, "ok", JSON.stringify(approved));
    const requestId = "contract-run-1";
    const launch = await startPlaytestingRun(
        {
            launchRequest: {
                schema: "autodev-playtest-launch-v1",
                mode: "adapter-accelerated",
                workspaceId: WORKSPACE_ID,
                requestId,
                capabilityRevision: "e".repeat(64),
                operation: { kind: "batch", assignments: [{ scenario: "tutorial", policy: "random", seed: "hold-1", maxSteps: 20 }] }
            }
        },
        config
    );
    assert.equal(launch.kind, "ok", JSON.stringify(launch));
    assert.ok(isPlaytestingRunStarted(launch.data));
    assert.equal(isPlaytestingRunStarted({ ...launch.data, sessions: [] }), false);
    const batchId = launch.data.batchId;
    const active = await fetchPlaytestingActiveRuns(WORKSPACE_ID, config);
    assert.equal(active.kind, "ok", JSON.stringify(active));
    assert.equal(active.data.runs[0]?.batchId, batchId);
    assert.equal(readActiveRuns(active)?.[0]?.batchId, batchId);
    const lookup = await lookupPlaytestingRequest({ workspaceId: WORKSPACE_ID, requestId }, config);
    assert.equal(lookup.kind, "ok", JSON.stringify(lookup));
    assert.equal(lookup.data.batchId, batchId);
    assert.ok(isPlaytestingRunRequestLookup(lookup.data, requestId));
    assert.equal(isPlaytestingRunRequestLookup(lookup.data, "other-request"), false);
    assert.equal(isPlaytestingRunRequestLookup({ ...lookup.data, assignmentCount: 2 }, requestId), false);
    const waiting = await waitForPlaytestingRun({ workspaceId: WORKSPACE_ID, batchId, waitMs: 0 }, config);
    assert.equal(waiting.kind, "ok", JSON.stringify(waiting));
    assert.equal(waiting.data.status, "running");
    const cancelled = await cancelPlaytestingRun({ workspaceId: WORKSPACE_ID, batchId }, config);
    assert.equal(cancelled.kind, "ok", JSON.stringify(cancelled));
    const decision = await decidePlaytestingComparison(
        {
            workspaceId: WORKSPACE_ID,
            comparisonId: "comparison-1",
            expectedVersion: 1,
            disposition: "hold",
            reason: "Wait for a fresh confirmation cohort."
        },
        config
    );
    assert.equal(decision.kind, "ok", JSON.stringify(decision));
    const expectedDecision = { workspaceId: WORKSPACE_ID, comparisonId: "comparison-1", expectedVersion: 1, disposition: "hold" } as const;
    assert.ok(isPlaytestingComparisonDecision(decision.data, expectedDecision));
    assert.equal(isPlaytestingComparisonDecision(decision.data, { ...expectedDecision, workspaceId: "fixture/other" }), false);
    assert.equal(isPlaytestingComparisonDecision(decision.data, { ...expectedDecision, expectedVersion: 2 }), false);
});

test("Usage acceptance telemetry proves the complete MCP zero-call interval", { timeout: 30_000 }, async (t) => {
    const baseUrl = await startAcceptanceFixture(t, "openlit-usage-fixture.ts", { AUTODEV_OPENLIT_USAGE_FIXTURE_PORT: "0" });
    const client = new OpenLITUsageClient({ baseUrl, serviceToken: "acceptance-contract-fixture-token" });
    const snapshot = await client.query({ range: "24H", values: {} });
    assert.equal(snapshot.kind, "ok", JSON.stringify(snapshot));
    assert.equal(snapshot.data.metrics.mcpCalls, 0);
    assert.deepEqual(snapshot.data.metrics.mcpCallsByServer, []);
    assert.equal(snapshot.data.metrics.mcpCallsByServerPartial, false);
});
