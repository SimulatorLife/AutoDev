import assert from "node:assert/strict";
import test from "node:test";

import { Cli, Mcp } from "incur";

import { createPlaytestingOperationsCli } from "../src/playtesting/mcp.ts";
import { playtestMcpSessionProvider } from "../src/playtesting/mcp-main.ts";
import { type PlaytestingRepositoryOps, type PlaytestRunControl } from "../src/playtesting/run-control.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";

const WORKSPACE_ID = "owner/game";
const OPERATION_NAME_COLLATOR = new Intl.Collator();

test("Playtesting Incur definitions mount as one CLI/API group and generate the matching MCP inventory", async () => {
    const calls: Array<{ readonly workspaceId: string; readonly actor: string; readonly role: string }> = [];
    const episodeQueries: Array<{
        readonly filters: Readonly<Record<string, unknown>>;
        readonly page: Readonly<{ readonly limit: number; readonly cursor?: string }>;
    }> = [];
    const playtestRepository = {
        listEpisodes: async (filters: Readonly<Record<string, unknown>>, page: { readonly limit: number; readonly cursor?: string }) => {
            episodeQueries.push({ filters, page });
            return { rows: [], total: 0, nextCursor: null };
        }
    } as unknown as PlaytestingRepositoryOps;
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
            throw new Error("The tested operations must not access artifacts.");
        },
        playtestRepository,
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

    const episodeParameters = new URLSearchParams({
        workspaceId: WORKSPACE_ID,
        q: "  boss fight ",
        startedAtFrom: "2025-03-01T00:00:00Z",
        startedAtTo: "2025-03-02T00:00:00+00:00",
        limit: "7",
        cursor: "cursor-1"
    });
    const episodeResponse = await rootCli.fetch(new Request(`http://localhost/playtesting/listEpisodes?${episodeParameters}`));
    assert.equal(episodeResponse.status, 200, await episodeResponse.clone().text());
    const episodeHttpResult = (await episodeResponse.json()) as { readonly ok: boolean; readonly data: unknown };
    assert.equal(episodeHttpResult.ok, true);
    assert.deepEqual(episodeHttpResult.data, {
        schema: "autodev-control-playtesting-page-v1",
        workspaceId: WORKSPACE_ID,
        resource: "episodes",
        readOnly: true,
        page: { rows: [], total: 0, nextCursor: null }
    });
    assert.deepEqual(episodeQueries[0], {
        filters: {
            workspaceId: WORKSPACE_ID,
            query: "boss fight",
            startedAtFrom: "2025-03-01T00:00:00Z",
            startedAtTo: "2025-03-02T00:00:00+00:00"
        },
        page: { limit: 7, cursor: "cursor-1" }
    });

    const defaultEpisodeResponse = await rootCli.fetch(
        new Request(`http://localhost/playtesting/listEpisodes?workspaceId=${encodeURIComponent(WORKSPACE_ID)}`)
    );
    assert.equal(defaultEpisodeResponse.status, 200);
    assert.deepEqual(episodeQueries[1], {
        filters: { workspaceId: WORKSPACE_ID },
        page: { limit: 50 }
    });

    const invalidEpisodeResponse = await rootCli.fetch(
        new Request(`http://localhost/playtesting/listEpisodes?workspaceId=${encodeURIComponent(WORKSPACE_ID)}&unexpected=1`)
    );
    assert.ok(invalidEpisodeResponse.status >= 400);
    assert.equal(episodeQueries.length, 2, "invalid episode filters do not reach the repository");

    const server = createPlaytestMcpServer(options);
    const registeredTools = (server as any)._registeredTools as Record<
        string,
        { readonly handler: (input: Record<string, unknown>) => Promise<{ readonly content: readonly { readonly text: string }[] }> }
    >;
    const commands = Cli.toCommands.get(playtestingCli);
    assert.ok(commands, "the canonical CLI definitions are available to Incur MCP projection");
    const canonicalMcpNames = Mcp.collectTools(commands, [])
        .map((tool) => tool.name)
        .sort(OPERATION_NAME_COLLATOR.compare);
    assert.deepEqual(Object.keys(registeredTools).sort(OPERATION_NAME_COLLATOR.compare), canonicalMcpNames);

    const mcpResult = await registeredTools["playtest.activeRuns"]!.handler({ workspaceId: WORKSPACE_ID });
    assert.deepEqual(JSON.parse(mcpResult.content[0]!.text), httpResult.data);
    assert.deepEqual(calls[1], { workspaceId: WORKSPACE_ID, actor: "operator@example.com", role: "root" });

    const mcpEpisodeResult = await registeredTools["playtest.listEpisodes"]!.handler({
        workspaceId: WORKSPACE_ID,
        q: "boss fight",
        startedAtFrom: "2025-03-01T00:00:00Z",
        startedAtTo: "2025-03-02T00:00:00+00:00",
        limit: 7,
        cursor: "cursor-1"
    });
    assert.deepEqual(JSON.parse(mcpEpisodeResult.content[0]!.text), episodeHttpResult.data);
    assert.deepEqual(episodeQueries[2], episodeQueries[0]);

    const invalidMcpEpisodeResult = await registeredTools["playtest.listEpisodes"]!.handler({
        workspaceId: WORKSPACE_ID,
        startedAtFrom: "2025-03-03T00:00:00Z",
        startedAtTo: "2025-03-02T00:00:00Z"
    });
    assert.equal("isError" in invalidMcpEpisodeResult ? invalidMcpEpisodeResult.isError : false, true);
    assert.equal(episodeQueries.length, 3, "MCP validates invalid ranges before repository access");
});
