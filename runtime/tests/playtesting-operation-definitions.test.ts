import assert from "node:assert/strict";
import test from "node:test";

import { Cli } from "incur";

import { createPlaytestingOperationsCli } from "../src/playtesting/mcp.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";
import { playtestMcpSessionProvider } from "../src/playtesting/mcp-main.ts";
import { type PlaytestRunControl } from "../src/playtesting/run-control.ts";

const WORKSPACE_ID = "owner/game";

const PLAYTEST_MCP_TOOL_NAMES = [
    "playtest.activeRuns",
    "playtest.branch",
    "playtest.cancel",
    "playtest.capabilities",
    "playtest.cohortMixShift",
    "playtest.compare",
    "playtest.decideComparison",
    "playtest.findings",
    "playtest.issueDrafts",
    "playtest.listEpisodes",
    "playtest.lookupRequest",
    "playtest.metrics",
    "playtest.policyValidity",
    "playtest.prepareCrossSessionReview",
    "playtest.prepareReview",
    "playtest.readEpisode",
    "playtest.readWindow",
    "playtest.run",
    "playtest.submitCrossSessionSynthesis",
    "playtest.submitDiscoveryReview",
    "playtest.submitReview",
    "playtest.triageFindings",
    "playtest.wait"
] as const;

test("Playtesting Incur definitions mount as one CLI/API group and generate the matching MCP inventory", async () => {
    const calls: Array<{ readonly workspaceId: string; readonly actor: string; readonly role: string }> = [];
    const sessionProvider = playtestMcpSessionProvider({
        workspaceId: WORKSPACE_ID,
        role: "root",
        actor: "operator@example.com",
        taskId: "task-playtesting",
        runId: "run-playtesting",
        repositoryRoot: null
    });
    const playtestRunControl = {
        listActiveRuns: async (session: { readonly actor: string; readonly role: string }, workspaceId: string) => {
            calls.push({ workspaceId, actor: session.actor, role: session.role });
            return [{ batchId: "batch-1" }];
        }
    } as unknown as PlaytestRunControl;
    const options = {
        sessionProvider,
        artifactStoreForWorkspace: () => {
            throw new Error("The active-run operation must not access artifacts.");
        },
        playtestRunControl
    };
    const playtestingCli = createPlaytestingOperationsCli(options);
    const rootCli = Cli.create("operations").command(playtestingCli);

    let help = "";
    await playtestingCli.serve(["activeRuns", "--help"], {
        stdout: (chunk) => {
            help += chunk;
        },
        exit: () => undefined
    });
    assert.match(help, /activeRuns/u);
    assert.match(help, /List active run identifiers/u);

    const response = await rootCli.fetch(new Request("http://localhost/playtesting/activeRuns?workspaceId=" + encodeURIComponent(WORKSPACE_ID)));
    assert.equal(response.status, 200);
    const httpResult = (await response.json()) as { readonly ok: boolean; readonly data: unknown };
    assert.equal(httpResult.ok, true);
    assert.deepEqual(httpResult.data, { runs: [{ batchId: "batch-1" }] });
    assert.deepEqual(calls, [{ workspaceId: WORKSPACE_ID, actor: "operator@example.com", role: "root" }]);

    const server = createPlaytestMcpServer(options);
    const registeredTools = (server as any)._registeredTools as Record<
        string,
        { readonly handler: (input: Record<string, unknown>) => Promise<{ readonly content: readonly { readonly text: string }[] }> }
    >;
    assert.deepEqual(Object.keys(registeredTools).sort(), [...PLAYTEST_MCP_TOOL_NAMES].sort());

    const mcpResult = await registeredTools["playtest.activeRuns"]!.handler({ workspaceId: WORKSPACE_ID });
    assert.deepEqual(JSON.parse(mcpResult.content[0]!.text), httpResult.data);
    assert.deepEqual(calls[1], { workspaceId: WORKSPACE_ID, actor: "operator@example.com", role: "root" });
});
